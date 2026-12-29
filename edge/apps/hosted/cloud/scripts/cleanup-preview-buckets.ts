import { Schema } from "effect";
import { isPreviewStage } from "../src/infrastructure/site-bucket-policy.ts";

const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
const BUCKETS_PER_PAGE = 1000;
const OBJECTS_PER_PAGE = 1000;
const MAX_LIST_PAGES = 1000;
const DEFAULT_MAX_DELETE_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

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
    Schema.NullOr(Schema.Struct({ cursor: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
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
  readonly randomImpl?: (() => number) | undefined;
  readonly log?: ((message: string) => void) | undefined;
}

export interface RetryRequestOptions {
  readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  readonly sleepImpl: (ms: number) => Promise<void>;
  readonly randomImpl?: (() => number) | undefined;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly label: string;
  readonly allowStatuses?: readonly number[] | undefined;
}

export interface PreviewBucketCleanupResult {
  readonly bucketName: string;
  readonly deletedObjects: number;
  readonly status: "deleted" | "already_deleted";
}

class TransientRequestError extends Error {}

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
  const resourceSlug = match?.[1];
  const bucketStage = match?.[2];

  return (
    resourceSlug !== undefined &&
    bucketStage === stage &&
    !RETIRED_OR_PROTECTED_BUCKET_SLUGS.has(resourceSlug)
  );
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
  return (await response.text().catch(() => "")).trim().slice(0, 400);
}

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;

  const trimmed = headerValue.trim();

  if (!/^\d+(?:\.\d+)?$/u.test(trimmed)) return null;

  const seconds = Number(trimmed);

  return Number.isFinite(seconds) && seconds >= 0
    ? Math.min(Math.ceil(seconds * 1000), MAX_RETRY_DELAY_MS)
    : null;
}

function computeRetryDelayMs(
  baseDelayMs: number,
  attempt: number,
  response: Response | null,
  randomImpl: () => number,
): number {
  const backoffMs = Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
  const jitteredMs = Math.round(backoffMs * (0.5 + 0.5 * randomImpl()));
  const retryAfterMs = parseRetryAfterMs(response?.headers.get("retry-after") ?? null);

  return retryAfterMs !== null ? Math.max(jitteredMs, retryAfterMs) : jitteredMs;
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: RetryRequestOptions,
): Promise<Response> {
  const maxAttempts = Math.max(1, options.maxAttempts);
  const randomImpl = options.randomImpl ?? Math.random;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response: Response;

    try {
      const signal = init.signal ?? AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS);
      response = await options.fetchImpl(url, { ...init, signal });
    } catch (cause: unknown) {
      if (attempt < maxAttempts) {
        await options.sleepImpl(
          computeRetryDelayMs(options.retryDelayMs, attempt, null, randomImpl),
        );
        continue;
      }

      throw new TransientRequestError(`${options.label}: network error (${formatError(cause)})`);
    }

    if (response.ok || options.allowStatuses?.includes(response.status) === true) return response;

    const body = await readErrorBody(response);

    const message = body
      ? `${options.label}: HTTP ${response.status} ${body}`
      : `${options.label}: HTTP ${response.status}`;

    const transient = response.status >= 500 || response.status === 429;

    if (attempt < maxAttempts && transient) {
      await options.sleepImpl(
        computeRetryDelayMs(options.retryDelayMs, attempt, response, randomImpl),
      );
      continue;
    }

    throw transient ? new TransientRequestError(message) : new Error(message);
  }

  throw new TransientRequestError(`${options.label}: exhausted ${maxAttempts} attempt(s).`);
}

function resolveTransport(options: PreviewBucketCleanupOptions) {
  return {
    apiBase: (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/u, ""),
    maxAttempts: Math.max(1, options.maxDeleteAttempts ?? DEFAULT_MAX_DELETE_ATTEMPTS),
    retryDelayMs: options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    randomImpl: options.randomImpl ?? Math.random,
    fetchImpl: options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init)),
    sleepImpl:
      options.sleepImpl ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    headers: { authorization: `Bearer ${options.apiToken}` },
  };
}

export async function emptyAndDeletePreviewBucket(
  bucketName: string,
  stage: string,
  options: PreviewBucketCleanupOptions,
): Promise<PreviewBucketCleanupResult> {
  assertPreviewSiteBucketForStage(bucketName, stage);

  const tx = resolveTransport(options);
  const objectsPerPage = options.objectsPerPage ?? OBJECTS_PER_PAGE;
  const bucketUrl = `${tx.apiBase}/accounts/${encodeURIComponent(options.accountId)}/r2/buckets/${encodeURIComponent(bucketName)}`;

  const listPage = async (cursor?: string) => {
    const objectsUrl = new URL(`${bucketUrl}/objects`);
    objectsUrl.searchParams.set("per_page", String(objectsPerPage));

    if (cursor !== undefined) objectsUrl.searchParams.set("cursor", cursor);

    const listRes = await fetchWithRetry(
      objectsUrl.toString(),
      { headers: tx.headers },
      {
        ...tx,
        label: `Failed to list objects in preview R2 bucket "${bucketName}"`,
        allowStatuses: [404],
      },
    );

    if (listRes.status === 404) return null;

    const decoded = Schema.decodeUnknownSync(R2ListObjectsResponse)(await listRes.json());
    const keys: string[] = [];

    for (const item of decoded.result ?? []) {
      if (item.key.length > 0) keys.push(item.key);
    }

    return { keys, nextCursor: decoded.result_info?.cursor ?? undefined };
  };

  const deleteBatch = async (
    keys: readonly string[],
  ): Promise<{ readonly gone: boolean; readonly deleted: number }> => {
    if (keys.length === 0) return { gone: false, deleted: 0 };

    const batchAttempts = keys.length > 1 ? Math.min(tx.maxAttempts, 2) : tx.maxAttempts;

    try {
      const delRes = await fetchWithRetry(
        `${bucketUrl}/objects`,
        {
          method: "DELETE",
          headers: { ...tx.headers, "content-type": "application/json" },
          body: JSON.stringify(keys),
        },
        {
          ...tx,
          maxAttempts: batchAttempts,
          label: `Failed to delete ${keys.length} object(s) from preview R2 bucket "${bucketName}"`,
          allowStatuses: [404],
        },
      );

      return delRes.status === 404
        ? { gone: true, deleted: 0 }
        : { gone: false, deleted: keys.length };
    } catch (cause: unknown) {
      if (!(cause instanceof TransientRequestError) || keys.length <= 1) throw cause;

      const refreshed = await listPage();

      if (refreshed === null) return { gone: true, deleted: 0 };

      let remaining = keys;

      if (refreshed.nextCursor === undefined) {
        const present = new Set(refreshed.keys);
        remaining = keys.filter((key) => present.has(key));
      }

      if (remaining.length === 0) return { gone: false, deleted: 0 };

      if (remaining.length === 1) return deleteBatch(remaining);

      const mid = Math.floor(remaining.length / 2);
      const left = await deleteBatch(remaining.slice(0, mid));

      if (left.gone) return left;

      const right = await deleteBatch(remaining.slice(mid));

      return { gone: right.gone, deleted: left.deleted + right.deleted };
    }
  };

  let deletedObjects = 0;

  for (let attempt = 1; attempt <= tx.maxAttempts; attempt += 1) {
    let cursor: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const listed = await listPage(cursor);

      if (listed === null) return { bucketName, deletedObjects, status: "already_deleted" };

      if (listed.keys.length > 0) {
        const batch = await deleteBatch(listed.keys);
        deletedObjects += batch.deleted;

        if (batch.gone) return { bucketName, deletedObjects, status: "already_deleted" };
      }

      if (listed.keys.length === 0 || !listed.nextCursor || listed.nextCursor === cursor) break;
      cursor = listed.nextCursor;
    }

    const deleteRes = await fetchWithRetry(
      bucketUrl,
      { method: "DELETE", headers: tx.headers },
      {
        ...tx,
        label: `Failed to delete preview R2 bucket "${bucketName}"`,
        allowStatuses: [404, 409],
      },
    );

    if (deleteRes.status === 404) return { bucketName, deletedObjects, status: "already_deleted" };

    if (deleteRes.ok) return { bucketName, deletedObjects, status: "deleted" };

    const body = await readErrorBody(deleteRes);

    if (attempt < tx.maxAttempts) {
      await tx.sleepImpl(computeRetryDelayMs(tx.retryDelayMs, attempt, deleteRes, tx.randomImpl));
      continue;
    }

    throw new Error(
      `Failed to delete preview R2 bucket "${bucketName}": HTTP ${deleteRes.status} ${body}`.trim(),
    );
  }

  throw new Error(
    `Failed to delete preview R2 bucket "${bucketName}" after ${tx.maxAttempts} attempt(s).`,
  );
}

export async function cleanupPreviewSiteBuckets(
  stage: string,
  options: PreviewBucketCleanupOptions,
): Promise<ReadonlyArray<PreviewBucketCleanupResult>> {
  assertPreviewStage(stage);

  const tx = resolveTransport(options);
  const bucketsPerPage = options.bucketsPerPage ?? BUCKETS_PER_PAGE;
  const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));
  const bucketsBase = `${tx.apiBase}/accounts/${encodeURIComponent(options.accountId)}/r2/buckets`;

  const targets: string[] = [];
  const seen = new Set<string>();
  let startAfter: string | undefined;

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const listUrl = new URL(bucketsBase);
    listUrl.searchParams.set("per_page", String(bucketsPerPage));
    listUrl.searchParams.set("name_contains", `-${stage}-`);

    if (startAfter !== undefined) listUrl.searchParams.set("start_after", startAfter);

    const listRes = await fetchWithRetry(
      listUrl.toString(),
      { headers: tx.headers },
      { ...tx, label: `Failed to list R2 buckets for preview stage "${stage}"` },
    );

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
      const detail = formatError(error);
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
