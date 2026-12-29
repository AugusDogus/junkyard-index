import { Schema } from "effect";
import { isPreviewStage } from "../src/infrastructure/site-bucket-policy.ts";

const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
const BUCKETS_PER_PAGE = 1000;
const OBJECTS_PER_PAGE = 1000;
const MAX_LIST_PAGES = 1000;
const DEFAULT_MAX_DELETE_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 1000;

const RETIRED_OR_PROTECTED_BUCKET_SLUGS = new Set(["production", "crawlreceipts", "crawlreports"]);

const PREVIEW_SITE_BUCKET_RE = /^junkyard-index-rewrite-([a-z0-9]+)-(pr-\d+)-[a-z0-9]+$/u;

const R2ListBucketsResponse = Schema.Struct({
  result: Schema.optionalKey(
    Schema.Struct({
      buckets: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
    }),
  ),
});

const R2ListObjectsResponse = Schema.Struct({
  result: Schema.optionalKey(Schema.Array(Schema.Struct({ key: Schema.String }))),
  result_info: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        cursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

export interface PreviewBucketCleanupOptions {
  readonly accountId: string;
  readonly apiToken: string;
  readonly apiBase?: string | undefined;
  readonly bucketsPerPage?: number | undefined;
  readonly objectsPerPage?: number | undefined;
  readonly maxDeleteAttempts?: number | undefined;
  readonly retryDelayMs?: number | undefined;
  readonly fetchImpl?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
  readonly sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  readonly log?: ((message: string) => void) | undefined;
}

export interface PreviewBucketCleanupResult {
  readonly bucketName: string;
  readonly deletedObjects: number;
  readonly status: "deleted" | "already_deleted";
}

function assertPreviewStage(stage: string): void {
  if (!isPreviewStage(stage)) {
    throw new Error(
      `Refusing preview R2 bucket cleanup for non-preview stage "${stage}". Expected "pr-<number>".`,
    );
  }
}

export function isPreviewSiteBucketForStage(bucketName: string, stage: string): boolean {
  if (!isPreviewStage(stage)) return false;

  const match = PREVIEW_SITE_BUCKET_RE.exec(bucketName);

  if (!match) return false;

  const [, resourceSlug, bucketStage] = match;

  if (
    resourceSlug === undefined ||
    bucketStage !== stage ||
    RETIRED_OR_PROTECTED_BUCKET_SLUGS.has(resourceSlug)
  ) {
    return false;
  }

  return true;
}

function assertPreviewSiteBucketForStage(bucketName: string, stage: string): void {
  assertPreviewStage(stage);

  if (!isPreviewSiteBucketForStage(bucketName, stage)) {
    throw new Error(
      `Refusing R2 bucket cleanup for "${bucketName}": bucket does not belong to preview stage "${stage}".`,
    );
  }
}

async function readErrorBody(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");

  return text.trim().slice(0, 400);
}

function isTransientStatus(status: number, allowConflict: boolean): boolean {
  return status >= 500 || status === 429 || (allowConflict && status === 409);
}

export async function emptyAndDeletePreviewBucket(
  bucketName: string,
  stage: string,
  options: PreviewBucketCleanupOptions,
): Promise<PreviewBucketCleanupResult> {
  assertPreviewSiteBucketForStage(bucketName, stage);

  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/u, "");
  const objectsPerPage = options.objectsPerPage ?? OBJECTS_PER_PAGE;
  const maxAttempts = Math.max(1, options.maxDeleteAttempts ?? DEFAULT_MAX_DELETE_ATTEMPTS);
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  const fetchImpl =
    options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));

  const sleepImpl =
    options.sleepImpl ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const headers = { authorization: `Bearer ${options.apiToken}` };

  const bucketUrl = `${apiBase}/accounts/${encodeURIComponent(options.accountId)}/r2/buckets/${encodeURIComponent(bucketName)}`;

  let deletedObjects = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let cursor: string | undefined;
    let retryMessage: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const objectsUrl = new URL(`${bucketUrl}/objects`);
      objectsUrl.searchParams.set("per_page", String(objectsPerPage));

      if (cursor !== undefined) objectsUrl.searchParams.set("cursor", cursor);

      const listRes = await fetchImpl(objectsUrl.toString(), { headers });

      if (listRes.status === 404) {
        return { bucketName, deletedObjects, status: "already_deleted" };
      }

      if (!listRes.ok) {
        const message = `Failed to list objects in preview R2 bucket "${bucketName}": HTTP ${listRes.status} ${await readErrorBody(listRes)}`;

        if (attempt < maxAttempts && isTransientStatus(listRes.status, false)) {
          retryMessage = message;
          break;
        }

        throw new Error(message);
      }

      const decoded = Schema.decodeUnknownSync(R2ListObjectsResponse)(await listRes.json());
      const keys: string[] = [];

      for (const item of decoded.result ?? []) {
        if (item.key.length > 0) keys.push(item.key);
      }

      if (keys.length > 0) {
        const delObjRes = await fetchImpl(`${bucketUrl}/objects`, {
          method: "DELETE",
          headers: {
            ...headers,
            "content-type": "application/json",
          },
          body: JSON.stringify(keys),
        });

        if (delObjRes.status === 404) {
          return { bucketName, deletedObjects, status: "already_deleted" };
        }

        if (!delObjRes.ok) {
          const message = `Failed to delete ${keys.length} object(s) from preview R2 bucket "${bucketName}": HTTP ${delObjRes.status} ${await readErrorBody(delObjRes)}`;

          if (attempt < maxAttempts && isTransientStatus(delObjRes.status, false)) {
            retryMessage = message;
            break;
          }

          throw new Error(message);
        }

        deletedObjects += keys.length;
      }

      const nextCursor = decoded.result_info?.cursor ?? undefined;

      if (keys.length === 0 || !nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    if (retryMessage !== undefined) {
      await sleepImpl(retryDelayMs * attempt);
      continue;
    }

    const deleteRes = await fetchImpl(bucketUrl, {
      method: "DELETE",
      headers,
    });

    if (deleteRes.status === 404) {
      return { bucketName, deletedObjects, status: "already_deleted" };
    }

    if (deleteRes.ok) {
      return { bucketName, deletedObjects, status: "deleted" };
    }

    const message = `Failed to delete preview R2 bucket "${bucketName}": HTTP ${deleteRes.status} ${await readErrorBody(deleteRes)}`;

    if (attempt < maxAttempts && isTransientStatus(deleteRes.status, true)) {
      await sleepImpl(retryDelayMs * attempt);
      continue;
    }

    throw new Error(message);
  }

  throw new Error(
    `Failed to delete preview R2 bucket "${bucketName}" after ${maxAttempts} attempt(s).`,
  );
}

export async function cleanupPreviewSiteBuckets(
  stage: string,
  options: PreviewBucketCleanupOptions,
): Promise<ReadonlyArray<PreviewBucketCleanupResult>> {
  assertPreviewStage(stage);

  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/u, "");
  const bucketsPerPage = options.bucketsPerPage ?? BUCKETS_PER_PAGE;

  const fetchImpl =
    options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));

  const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));
  const headers = { authorization: `Bearer ${options.apiToken}` };
  const bucketsBase = `${apiBase}/accounts/${encodeURIComponent(options.accountId)}/r2/buckets`;

  const targets: string[] = [];
  const seen = new Set<string>();
  let startAfter: string | undefined;

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const listUrl = new URL(bucketsBase);
    listUrl.searchParams.set("per_page", String(bucketsPerPage));
    listUrl.searchParams.set("name_contains", `-${stage}-`);

    if (startAfter !== undefined) listUrl.searchParams.set("start_after", startAfter);

    const listRes = await fetchImpl(listUrl.toString(), { headers });

    if (!listRes.ok) {
      throw new Error(
        `Failed to list R2 buckets for preview stage "${stage}": HTTP ${listRes.status} ${await readErrorBody(listRes)}`,
      );
    }

    const decoded = Schema.decodeUnknownSync(R2ListBucketsResponse)(await listRes.json());
    const rawBuckets = decoded.result?.buckets ?? [];

    for (const bucket of rawBuckets) {
      if (isPreviewSiteBucketForStage(bucket.name, stage) && !seen.has(bucket.name)) {
        seen.add(bucket.name);
        targets.push(bucket.name);
      }
    }

    const lastBucket = rawBuckets[rawBuckets.length - 1]?.name;

    if (rawBuckets.length < bucketsPerPage || !lastBucket || lastBucket === startAfter) break;
    startAfter = lastBucket;
  }

  if (targets.length === 0) {
    log(`Preview R2 cleanup (${stage}): 0 leftover buckets.`);

    return [];
  }

  const results: PreviewBucketCleanupResult[] = [];
  const failures: string[] = [];

  for (const bucketName of targets) {
    try {
      const result = await emptyAndDeletePreviewBucket(bucketName, stage, options);
      results.push(result);
      log(
        `Preview R2 cleanup (${stage}): ${result.status} ${result.bucketName} (${result.deletedObjects} objects removed).`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${bucketName}: ${detail}`);
      log(`Preview R2 cleanup (${stage}): failed ${bucketName} (${detail}).`);
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `Preview R2 cleanup (${stage}) failed for ${failures.length}/${targets.length} bucket(s): ${failures.join("; ")}`,
    );
  }

  return results;
}
