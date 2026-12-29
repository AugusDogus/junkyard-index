import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Schema } from "effect";
import {
  cleanupPreviewSiteBuckets,
  fetchWithRetry,
  isPreviewSiteBucketForStage,
} from "./cleanup-preview-buckets.ts";
import { deletePreviewBranch } from "./preview-branch.ts";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_PLANETSCALE_API_BASE = "https://api.planetscale.com/v1";
const DEFAULT_CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
const DEFAULT_PLANETSCALE_ORG = "whisp";
const DEFAULT_PLANETSCALE_DATABASE = "junkyard-index-rewrite";
const DEFAULT_STATE_FILE = ".orphan-reaper-state.json";

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_DURATION_MS = 18 * 60 * 1000;
export const DEFAULT_STUCK_THRESHOLD_MS = 3 * 24 * 60 * 60 * 1000;

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 1000;
const MAX_PAGES = 50;
const PER_PAGE = 100;
const R2_BUCKETS_PER_PAGE = 1000;

const PREVIEW_STAGE_RE = /^pr-(\d+)$/u;
const PREVIEW_API_WORKER_RE = /^junkyard-index-rewrite-api-(pr-\d+)(?:-[a-z0-9]+)?$/u;
const PREVIEW_BUCKET_RE = /^junkyard-index-rewrite-[a-z0-9]+-(pr-\d+)-[a-z0-9]+$/u;
const SENSITIVE_KEY = /(?:SECRET|TOKEN|PASSWORD|KEY|DATABASE_URL|PROXY_URL|DSN)/iu;

const DeployEnv = Schema.Record(Schema.String, Schema.String);
const FailureStateSchema = Schema.Record(Schema.String, Schema.Number);

const OpenPullRequestsResponse = Schema.Array(
  Schema.Struct({ number: Schema.Number, state: Schema.String }),
);

const PullRequestDetailResponse = Schema.Struct({
  number: Schema.Number,
  state: Schema.Literals(["open", "closed"]),
});

const PlanetScaleBranchesResponse = Schema.Struct({
  data: Schema.Array(Schema.Struct({ name: Schema.NonEmptyString })),
  next_page_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const CloudflareWorkersListResponse = Schema.Struct({
  success: Schema.optionalKey(Schema.Boolean),
  result: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.NonEmptyString }))),
});

const CloudflareR2BucketsResponse = Schema.Struct({
  success: Schema.optionalKey(Schema.Boolean),
  result: Schema.optionalKey(
    Schema.Struct({
      buckets: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.NonEmptyString }))),
    }),
  ),
});

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

type LogFn = (message: string) => void;

export interface PreviewStage {
  readonly stage: string;
  readonly prNumber: number;
}

export interface PreviewStageResources {
  readonly stage: string;
  readonly prNumber: number;
  readonly hasBranch: boolean;
  readonly workers: readonly string[];
  readonly buckets: readonly string[];
}

export interface OrphanCleanupFailure {
  readonly stage: string;
  readonly error: string;
  readonly firstFailedAt: number;
  readonly stuck: boolean;
}

export interface ReapOrphanPreviewsOptions {
  readonly repo: string;
  readonly githubToken: string;
  readonly planetScaleToken: string;
  readonly cloudflareAccountId: string;
  readonly cloudflareApiToken: string;
  readonly dryRun: boolean;
  readonly concurrency?: number | undefined;
  readonly maxDurationMs?: number | undefined;
  readonly stuckThresholdMs?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly retryDelayMs?: number | undefined;
  readonly priorFailureState?: Readonly<Record<string, number>> | undefined;
  readonly githubApiBase?: string | undefined;
  readonly planetScaleApiBase?: string | undefined;
  readonly planetScaleOrg?: string | undefined;
  readonly planetScaleDatabase?: string | undefined;
  readonly cloudflareApiBase?: string | undefined;
  readonly fetchImpl?: FetchFn | undefined;
  readonly sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  readonly randomImpl?: (() => number) | undefined;
  readonly now?: (() => number) | undefined;
  readonly runDestroyPreview?: ((stage: string) => Promise<void>) | undefined;
  readonly log?: LogFn | undefined;
}

export interface ReapOrphanPreviewsResult {
  readonly dryRun: boolean;
  readonly openPrCount: number;
  readonly discoveredStages: readonly PreviewStageResources[];
  readonly confirmedOrphans: readonly PreviewStageResources[];
  readonly skippedStages: readonly { readonly stage: string; readonly reason: string }[];
  readonly cleanedStages: readonly string[];
  readonly deferredStages: readonly string[];
  readonly failures: readonly OrphanCleanupFailure[];
  readonly stuckFailures: readonly OrphanCleanupFailure[];
  readonly failureState: Readonly<Record<string, number>>;
  readonly stoppedForTimeBudget: boolean;
  readonly needsAttention: boolean;
  readonly shouldFailRun: boolean;
}

export interface CollectPreviewResourcesInput {
  readonly branches: readonly string[];
  readonly workers: readonly string[];
  readonly buckets: readonly string[];
}

interface HttpClientContext {
  readonly fetchImpl: FetchFn;
  readonly sleepImpl: (ms: number) => Promise<void>;
  readonly randomImpl: () => number;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
}

interface StageContext extends HttpClientContext {
  readonly options: ReapOrphanPreviewsOptions;
  readonly githubApiBase: string;
  readonly psApiBase: string;
  readonly cfApiBase: string;
  readonly psOrg: string;
  readonly psDatabase: string;
  readonly runDestroyPreview: (stage: string) => Promise<void>;
  readonly log: LogFn;
}

type StageOutcome =
  | { readonly kind: "skipped"; readonly stage: string; readonly reason: string }
  | { readonly kind: "dry_run"; readonly resource: PreviewStageResources }
  | { readonly kind: "cleaned"; readonly resource: PreviewStageResources }
  | {
      readonly kind: "failed";
      readonly resource: PreviewStageResources | null;
      readonly stage: string;
      readonly error: string;
    };

const defaultFetch: FetchFn = (input, init) => fetch(input, init);
const defaultLog: LogFn = (message) => process.stdout.write(`${message}\n`);

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const normalizeBase = (base: string | undefined, fallback: string): string =>
  (base ?? fallback).replace(/\/+$/u, "");

function parseRepoSlug(repo: string) {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(repo.trim());

  if (!match?.[1] || !match[2]) throw new Error(`Invalid GitHub repository slug: ${repo}`);

  return { owner: match[1], name: match[2] };
}

const githubHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
});

const sanitizeOutputValue = (value: string): string => value.replace(/[\r\n]+/gu, " ").trim();

/**
 * Strictly parse a canonical preview stage (`pr-<positive-integer>`).
 * Rejects `main`, `measure-save`, `production`, and every non-preview name.
 */
export function parsePreviewStage(stage: string): PreviewStage | null {
  const match = PREVIEW_STAGE_RE.exec(stage);

  if (!match?.[1]) return null;

  const prNumber = Number.parseInt(match[1], 10);

  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || stage !== `pr-${prNumber}`) return null;

  return { stage, prNumber };
}

export const extractPreviewBranchStage = (branchName: string): PreviewStage | null =>
  parsePreviewStage(branchName);

export function extractPreviewWorkerStage(workerName: string): PreviewStage | null {
  const match = PREVIEW_API_WORKER_RE.exec(workerName);

  return match?.[1] ? parsePreviewStage(match[1]) : null;
}

export function extractPreviewBucketStage(bucketName: string): PreviewStage | null {
  const match = PREVIEW_BUCKET_RE.exec(bucketName);
  const parsed = match?.[1] ? parsePreviewStage(match[1]) : null;

  return parsed && isPreviewSiteBucketForStage(bucketName, parsed.stage) ? parsed : null;
}

export const hasActiveBillingResources = (resource: PreviewStageResources): boolean =>
  resource.hasBranch || resource.workers.length > 0;

export function collectPreviewResources(
  input: CollectPreviewResourcesInput,
): readonly PreviewStageResources[] {
  const byStage = new Map<
    string,
    {
      readonly stage: string;
      readonly prNumber: number;
      hasBranch: boolean;
      readonly workers: Set<string>;
      readonly buckets: Set<string>;
    }
  >();

  const ensureEntry = (parsed: PreviewStage) => {
    const existing = byStage.get(parsed.stage);

    if (existing) return existing;

    const created = {
      stage: parsed.stage,
      prNumber: parsed.prNumber,
      hasBranch: false,
      workers: new Set<string>(),
      buckets: new Set<string>(),
    };

    byStage.set(parsed.stage, created);

    return created;
  };

  for (const branch of input.branches) {
    const parsed = extractPreviewBranchStage(branch);

    if (parsed) ensureEntry(parsed).hasBranch = true;
  }

  for (const worker of input.workers) {
    const parsed = extractPreviewWorkerStage(worker);

    if (parsed) ensureEntry(parsed).workers.add(worker);
  }

  for (const bucket of input.buckets) {
    const parsed = extractPreviewBucketStage(bucket);

    if (parsed) ensureEntry(parsed).buckets.add(bucket);
  }

  return [...byStage.values()]
    .toSorted((a, b) => {
      const aPriority = a.hasBranch || a.workers.size > 0 ? 0 : 1;
      const bPriority = b.hasBranch || b.workers.size > 0 ? 0 : 1;

      return aPriority !== bPriority ? aPriority - bPriority : a.prNumber - b.prNumber;
    })
    .map((entry) => ({
      stage: entry.stage,
      prNumber: entry.prNumber,
      hasBranch: entry.hasBranch,
      workers: [...entry.workers].toSorted(),
      buckets: [...entry.buckets].toSorted(),
    }));
}

async function listOpenPullRequestNumbers(
  repo: string,
  token: string,
  apiBase: string,
  http: HttpClientContext,
): Promise<ReadonlySet<number>> {
  const slug = parseRepoSlug(repo);

  if (token.trim().length === 0)
    throw new Error("GH_TOKEN is required to list open pull requests.");

  const openPrNumbers = new Set<number>();

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${apiBase}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.name)}/pulls?state=open&per_page=${PER_PAGE}&page=${page}`;

    const response = await fetchWithRetry(
      url,
      { headers: githubHeaders(token) },
      { ...http, label: `Failed to list open pull requests (page ${page})` },
    );

    const items = Schema.decodeUnknownSync(OpenPullRequestsResponse)(await response.json());

    for (const item of items) {
      if (Number.isSafeInteger(item.number) && item.number > 0) openPrNumbers.add(item.number);
    }

    if (items.length < PER_PAGE) return openPrNumbers;
  }

  throw new Error(
    `Refusing to continue: open pull request listing reached pagination safety limit (${MAX_PAGES * PER_PAGE}).`,
  );
}

async function fetchPullRequestState(
  repo: string,
  prNumber: number,
  token: string,
  apiBase: string,
  http: HttpClientContext,
): Promise<"open" | "closed"> {
  const slug = parseRepoSlug(repo);

  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid pull request number: ${String(prNumber)}`);
  }

  if (token.trim().length === 0) {
    throw new Error("GH_TOKEN is required to confirm pull request state.");
  }

  const url = `${apiBase}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.name)}/pulls/${prNumber}`;

  const response = await fetchWithRetry(
    url,
    { headers: githubHeaders(token) },
    { ...http, label: `Failed to confirm PR #${prNumber} state` },
  );

  const detail = Schema.decodeUnknownSync(PullRequestDetailResponse)(await response.json());

  if (detail.number !== prNumber) {
    throw new Error(
      `GitHub PR lookup mismatch: expected #${prNumber}, got #${String(detail.number)}.`,
    );
  }

  return detail.state;
}

async function listPlanetScaleBranches(
  token: string,
  apiBase: string,
  org: string,
  database: string,
  http: HttpClientContext,
): Promise<readonly string[]> {
  if (!token.includes(":")) {
    throw new Error("PLANETSCALE_PREVIEW_TOKEN must be formatted as '<token_id>:<token>'.");
  }

  const branches: string[] = [];

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${apiBase}/organizations/${encodeURIComponent(org)}/databases/${encodeURIComponent(database)}/branches?per_page=${PER_PAGE}&page=${page}`;

    const response = await fetchWithRetry(
      url,
      { headers: { authorization: token, accept: "application/json" } },
      { ...http, label: `Failed to list PlanetScale branches (page ${page})` },
    );

    const decoded = Schema.decodeUnknownSync(PlanetScaleBranchesResponse)(await response.json());

    for (const branch of decoded.data) branches.push(branch.name);

    if (!decoded.next_page_url || decoded.data.length === 0) break;
  }

  return branches;
}

async function listCloudflareWorkers(
  accountId: string,
  token: string,
  apiBase: string,
  http: HttpClientContext,
): Promise<readonly string[]> {
  const url = `${apiBase}/accounts/${encodeURIComponent(accountId)}/workers/scripts`;

  const response = await fetchWithRetry(
    url,
    { headers: { authorization: `Bearer ${token}`, accept: "application/json" } },
    { ...http, label: "Failed to list Cloudflare Workers" },
  );

  const decoded = Schema.decodeUnknownSync(CloudflareWorkersListResponse)(await response.json());

  if (decoded.success === false) {
    throw new Error("Cloudflare Workers list API returned success=false.");
  }

  return (decoded.result ?? []).map((script) => script.id);
}

async function listCloudflareR2Buckets(
  accountId: string,
  token: string,
  apiBase: string,
  http: HttpClientContext,
): Promise<readonly string[]> {
  const buckets: string[] = [];
  let startAfter: string | undefined;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = new URL(`${apiBase}/accounts/${encodeURIComponent(accountId)}/r2/buckets`);
    url.searchParams.set("per_page", String(R2_BUCKETS_PER_PAGE));

    if (startAfter !== undefined) url.searchParams.set("start_after", startAfter);

    const response = await fetchWithRetry(
      url.toString(),
      { headers: { authorization: `Bearer ${token}`, accept: "application/json" } },
      { ...http, label: `Failed to list Cloudflare R2 buckets (page ${page})` },
    );

    const decoded = Schema.decodeUnknownSync(CloudflareR2BucketsResponse)(await response.json());

    if (decoded.success === false) {
      throw new Error("Cloudflare R2 bucket list API returned success=false.");
    }

    const rawBuckets = decoded.result?.buckets ?? [];

    for (const bucket of rawBuckets) buckets.push(bucket.name);

    const lastBucket = rawBuckets[rawBuckets.length - 1]?.name;

    if (rawBuckets.length < R2_BUCKETS_PER_PAGE || !lastBucket || lastBucket === startAfter) break;

    startAfter = lastBucket;
  }

  return buckets;
}

function defaultRunDestroyPreview(stage: string): Promise<void> {
  if (parsePreviewStage(stage) === null) {
    return Promise.reject(new Error(`Refusing destroy-preview for non-preview stage: ${stage}`));
  }

  return new Promise((resolve, reject) => {
    const child = spawn("bun", ["run", "deploy:ci", "destroy-preview", stage], {
      cwd: process.cwd(),
      env: process.env,
      stdio: "inherit",
    });

    child.on("error", (error) => {
      reject(new Error(`destroy-preview ${stage} failed to start: ${error.message}`));
    });

    child.on("close", (code, signal) => {
      if (code === 0) return resolve();

      const detail = signal ? `signal ${signal}` : `status ${code ?? 1}`;
      reject(new Error(`destroy-preview ${stage} exited with ${detail}.`));
    });
  });
}

async function listStageWorkers(stage: string, ctx: StageContext): Promise<readonly string[]> {
  const all = await listCloudflareWorkers(
    ctx.options.cloudflareAccountId,
    ctx.options.cloudflareApiToken,
    ctx.cfApiBase,
    ctx,
  );

  return all.filter((worker) => extractPreviewWorkerStage(worker)?.stage === stage);
}

async function deleteStageWorkers(
  stage: string,
  workers: readonly string[],
  ctx: StageContext,
  stageErrors: string[],
): Promise<void> {
  const cfHeaders = {
    authorization: `Bearer ${ctx.options.cloudflareApiToken}`,
    accept: "application/json",
  };

  for (const worker of workers) {
    if (parsePreviewStage(stage) === null || extractPreviewWorkerStage(worker)?.stage !== stage) {
      stageErrors.push(`Refusing Worker deletion for "${worker}": stage mismatch.`);
      continue;
    }

    try {
      const url = `${ctx.cfApiBase}/accounts/${encodeURIComponent(ctx.options.cloudflareAccountId)}/workers/scripts/${encodeURIComponent(worker)}?force=true`;

      await fetchWithRetry(
        url,
        { method: "DELETE", headers: cfHeaders },
        { ...ctx, label: `Failed to delete preview Worker "${worker}"`, allowStatuses: [404] },
      );

      ctx.log(`Deleted surviving preview Worker ${worker} via ?force=true.`);
    } catch (cause: unknown) {
      stageErrors.push(errorMessage(cause));
    }
  }

  try {
    const remaining = await listStageWorkers(stage, ctx);

    if (remaining.length > 0) {
      stageErrors.push(
        `Leftover preview Worker(s) survived fallback delete: ${remaining.join(", ")}`,
      );
    }
  } catch (verifyCause: unknown) {
    stageErrors.push(`Failed to verify preview Worker removal: ${errorMessage(verifyCause)}`);
  }
}

async function processCandidateStage(
  resource: PreviewStageResources,
  ctx: StageContext,
): Promise<StageOutcome> {
  let state: "open" | "closed";

  try {
    state = await fetchPullRequestState(
      ctx.options.repo,
      resource.prNumber,
      ctx.options.githubToken,
      ctx.githubApiBase,
      ctx,
    );
  } catch (cause: unknown) {
    const msg = errorMessage(cause);
    ctx.log(`Refusing to delete ${resource.stage}: ${msg}`);

    return { kind: "failed", resource: null, stage: resource.stage, error: msg };
  }

  if (state !== "closed") {
    return { kind: "skipped", stage: resource.stage, reason: "PR is open on re-check" };
  }

  if (ctx.options.dryRun) {
    ctx.log(
      `[dry-run] Would reap ${resource.stage} (branch=${String(resource.hasBranch)}, workers=${resource.workers.length}, buckets=${resource.buckets.length})`,
    );

    return { kind: "dry_run", resource };
  }

  const stageErrors: string[] = [];

  const bucketOptions = {
    accountId: ctx.options.cloudflareAccountId,
    apiToken: ctx.options.cloudflareApiToken,
    apiBase: ctx.cfApiBase,
    maxDeleteAttempts: ctx.maxAttempts,
    retryDelayMs: ctx.retryDelayMs,
    fetchImpl: ctx.fetchImpl,
    sleepImpl: ctx.sleepImpl,
    randomImpl: ctx.randomImpl,
    log: ctx.log,
  };

  if (!hasActiveBillingResources(resource)) {
    ctx.log(
      `Reaping bucket-only closed-PR preview ${resource.stage} directly via R2 API (buckets=${resource.buckets.length}, skipping destroy-preview)`,
    );

    try {
      await cleanupPreviewSiteBuckets(resource.stage, bucketOptions);
    } catch (cause: unknown) {
      stageErrors.push(errorMessage(cause));
    }
  } else {
    ctx.log(
      `Reaping confirmed closed-PR preview ${resource.stage} (branch=${String(resource.hasBranch)}, workers=${resource.workers.length}, buckets=${resource.buckets.length})`,
    );

    let destroyFailed = false;

    try {
      await ctx.runDestroyPreview(resource.stage);
    } catch (cause: unknown) {
      destroyFailed = true;
      const msg = errorMessage(cause);
      ctx.log(`destroy-preview ${resource.stage} failed: ${msg}`);
      stageErrors.push(msg);
    }

    let survivingWorkers: readonly string[] = [];

    if (resource.workers.length > 0) {
      try {
        survivingWorkers = await listStageWorkers(resource.stage, ctx);
      } catch (verifyCause: unknown) {
        stageErrors.push(`Failed to verify preview Worker removal: ${errorMessage(verifyCause)}`);
      }
    }

    const needsFallback =
      survivingWorkers.length > 0 ||
      (destroyFailed && (resource.buckets.length > 0 || resource.hasBranch));

    if (needsFallback) {
      let fallbackState: "open" | "closed" | null = null;

      try {
        fallbackState = await fetchPullRequestState(
          ctx.options.repo,
          resource.prNumber,
          ctx.options.githubToken,
          ctx.githubApiBase,
          ctx,
        );
      } catch (recheckCause: unknown) {
        const recheckMsg = errorMessage(recheckCause);
        ctx.log(`Skipping fallback deletes for ${resource.stage}: ${recheckMsg}`);
        stageErrors.push(recheckMsg);
      }

      if (fallbackState === "open") {
        ctx.log(`Skipping fallback deletes for ${resource.stage}: PR is open on re-check.`);

        if (!destroyFailed) {
          return { kind: "skipped", stage: resource.stage, reason: "PR is open on re-check" };
        }
      } else if (fallbackState === "closed") {
        if (survivingWorkers.length > 0) {
          await deleteStageWorkers(resource.stage, survivingWorkers, ctx, stageErrors);
        }

        if (destroyFailed && resource.buckets.length > 0) {
          try {
            await cleanupPreviewSiteBuckets(resource.stage, bucketOptions);
          } catch (fallbackCause: unknown) {
            stageErrors.push(errorMessage(fallbackCause));
          }
        }

        if (destroyFailed && resource.hasBranch) {
          try {
            await deletePreviewBranch(ctx.options.planetScaleToken, resource.stage, {
              apiBase: ctx.psApiBase,
              org: ctx.psOrg,
              database: ctx.psDatabase,
              fetchImpl: ctx.fetchImpl,
              log: ctx.log,
            });
          } catch (fallbackCause: unknown) {
            stageErrors.push(errorMessage(fallbackCause));
          }
        }
      }
    }
  }

  return stageErrors.length === 0
    ? { kind: "cleaned", resource }
    : { kind: "failed", resource, stage: resource.stage, error: stageErrors.join("; ") };
}

export function loadFailureState(stateFilePath: string, log: LogFn = defaultLog) {
  const valid: Record<string, number> = {};

  if (!existsSync(stateFilePath)) return valid;

  try {
    const decoded = Schema.decodeUnknownSync(FailureStateSchema)(
      JSON.parse(readFileSync(stateFilePath, "utf8")),
    );

    for (const [stage, timestamp] of Object.entries(decoded)) {
      if (parsePreviewStage(stage) !== null && Number.isFinite(timestamp) && timestamp > 0) {
        valid[stage] = timestamp;
      }
    }

    return valid;
  } catch (cause: unknown) {
    log(`Ignoring unreadable orphan reaper state file (${stateFilePath}): ${errorMessage(cause)}`);

    return {};
  }
}

export function saveFailureState(
  stateFilePath: string,
  state: Readonly<Record<string, number>>,
): void {
  writeFileSync(stateFilePath, `${JSON.stringify(state, null, 2)}\n`);
}

export async function reapOrphanPreviews(
  options: ReapOrphanPreviewsOptions,
): Promise<ReapOrphanPreviewsResult> {
  const now = options.now ?? Date.now;
  const log = options.log ?? defaultLog;
  const githubApiBase = normalizeBase(options.githubApiBase, DEFAULT_GITHUB_API_BASE);
  const psApiBase = normalizeBase(options.planetScaleApiBase, DEFAULT_PLANETSCALE_API_BASE);
  const cfApiBase = normalizeBase(options.cloudflareApiBase, DEFAULT_CLOUDFLARE_API_BASE);
  const psOrg = options.planetScaleOrg ?? DEFAULT_PLANETSCALE_ORG;
  const psDatabase = options.planetScaleDatabase ?? DEFAULT_PLANETSCALE_DATABASE;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY));
  const maxDurationMs = Math.max(0, options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
  const stuckThresholdMs = Math.max(1, options.stuckThresholdMs ?? DEFAULT_STUCK_THRESHOLD_MS);
  const priorFailureState = options.priorFailureState ?? {};
  const startedAtMs = now();

  const http: HttpClientContext = {
    fetchImpl: options.fetchImpl ?? defaultFetch,
    sleepImpl: options.sleepImpl ?? defaultSleep,
    randomImpl: options.randomImpl ?? Math.random,
    maxAttempts: Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
    retryDelayMs: Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS),
  };

  // Fail closed: never inspect or delete anything if GitHub open-PR lookup fails.
  const openPrNumbers = await listOpenPullRequestNumbers(
    options.repo,
    options.githubToken,
    githubApiBase,
    http,
  );

  log(`Found ${openPrNumbers.size} open pull request(s) in ${options.repo}.`);

  const [branches, workers, buckets] = await Promise.all([
    listPlanetScaleBranches(options.planetScaleToken, psApiBase, psOrg, psDatabase, http),
    listCloudflareWorkers(options.cloudflareAccountId, options.cloudflareApiToken, cfApiBase, http),
    listCloudflareR2Buckets(
      options.cloudflareAccountId,
      options.cloudflareApiToken,
      cfApiBase,
      http,
    ),
  ]);

  const discoveredStages = collectPreviewResources({ branches, workers, buckets });

  const stageOutcomes: Array<StageOutcome | undefined> = Array.from({
    length: discoveredStages.length,
  });

  const candidateIndices: number[] = [];

  for (let index = 0; index < discoveredStages.length; index += 1) {
    const resource = discoveredStages[index];

    if (!resource) continue;

    if (parsePreviewStage(resource.stage) === null) {
      stageOutcomes[index] = {
        kind: "skipped",
        stage: resource.stage,
        reason: "Invalid preview stage format",
      };
    } else if (openPrNumbers.has(resource.prNumber)) {
      stageOutcomes[index] = { kind: "skipped", stage: resource.stage, reason: "PR is open" };
    } else {
      candidateIndices.push(index);
    }
  }

  const stageCtx: StageContext = {
    ...http,
    options,
    githubApiBase,
    psApiBase,
    cfApiBase,
    psOrg,
    psDatabase,
    runDestroyPreview: options.runDestroyPreview ?? defaultRunDestroyPreview,
    log,
  };

  let budgetExhausted = false;

  const runPool = async (indices: readonly number[]): Promise<void> => {
    let cursor = 0;

    const workersList = Array.from({ length: Math.min(concurrency, indices.length) }, async () => {
      while (!budgetExhausted) {
        if (now() - startedAtMs >= maxDurationMs) {
          budgetExhausted = true;
          break;
        }

        const stageIndex = indices[cursor];
        cursor += 1;

        if (stageIndex === undefined) break;

        const resource = discoveredStages[stageIndex];

        if (resource) stageOutcomes[stageIndex] = await processCandidateStage(resource, stageCtx);
      }
    });

    await Promise.all(workersList);
  };

  await runPool(candidateIndices);

  // Requeue failed bucket-only stages for one end-of-run pass if still within soft deadline.
  if (!options.dryRun && !budgetExhausted && now() - startedAtMs < maxDurationMs) {
    const retryIndices = candidateIndices.filter((index) => {
      const outcome = stageOutcomes[index];

      return (
        outcome?.kind === "failed" &&
        outcome.resource !== null &&
        !hasActiveBillingResources(outcome.resource)
      );
    });

    if (retryIndices.length > 0) {
      log(`Retrying ${retryIndices.length} failed bucket-only stage(s) at end of run...`);
      await runPool(retryIndices);
    }
  }

  const confirmedOrphans: PreviewStageResources[] = [];
  const skippedStages: { readonly stage: string; readonly reason: string }[] = [];
  const cleanedStages: string[] = [];
  const deferredStages: string[] = [];
  const failures: OrphanCleanupFailure[] = [];
  const stuckFailures: OrphanCleanupFailure[] = [];
  const nextFailureState: Record<string, number> = {};
  const completedAtMs = now();

  for (let index = 0; index < discoveredStages.length; index += 1) {
    const resource = discoveredStages[index];
    const outcome = stageOutcomes[index];

    if (!resource) continue;

    if (outcome === undefined) {
      deferredStages.push(resource.stage);

      if (priorFailureState[resource.stage] !== undefined) {
        nextFailureState[resource.stage] = priorFailureState[resource.stage] ?? completedAtMs;
      }

      continue;
    }

    if (outcome.kind === "skipped") {
      skippedStages.push({ stage: outcome.stage, reason: outcome.reason });
    } else if (outcome.kind === "dry_run") {
      confirmedOrphans.push(outcome.resource);
    } else if (outcome.kind === "cleaned") {
      confirmedOrphans.push(outcome.resource);
      cleanedStages.push(outcome.resource.stage);
    } else {
      if (outcome.resource) confirmedOrphans.push(outcome.resource);

      const firstFailedAt = priorFailureState[outcome.stage] ?? completedAtMs;
      const stuck = completedAtMs - firstFailedAt >= stuckThresholdMs;
      nextFailureState[outcome.stage] = firstFailedAt;

      const failure: OrphanCleanupFailure = {
        stage: outcome.stage,
        error: outcome.error,
        firstFailedAt,
        stuck,
      };

      failures.push(failure);

      if (stuck) stuckFailures.push(failure);
    }
  }

  const stoppedForTimeBudget = deferredStages.length > 0;

  if (stoppedForTimeBudget) {
    log(
      `Soft time budget reached (${completedAtMs - startedAtMs}ms >= ${maxDurationMs}ms); stopping cleanly with ${deferredStages.length} stage(s) remaining for the next run.`,
    );
  }

  return {
    dryRun: options.dryRun,
    openPrCount: openPrNumbers.size,
    discoveredStages,
    confirmedOrphans,
    skippedStages,
    cleanedStages,
    deferredStages,
    failures,
    stuckFailures,
    failureState: options.dryRun ? priorFailureState : nextFailureState,
    stoppedForTimeBudget,
    needsAttention: failures.length > 0 || (!options.dryRun && stoppedForTimeBudget),
    shouldFailRun: stuckFailures.length > 0,
  };
}

function parseCliArgs(args: readonly string[]) {
  let dryRun = false;
  let stateFile = DEFAULT_STATE_FILE;
  const usage = "Usage: bun scripts/cleanup-orphan-previews.ts [--dry-run] [--state-file <path>]";

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (!arg) continue;

    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--state-file") {
      const next = args[index + 1];

      if (!next) throw new Error(`Missing value for --state-file. ${usage}`);

      stateFile = next;
      index += 1;
    } else if (arg.startsWith("--state-file=")) {
      const value = arg.slice("--state-file=".length);

      if (!value) throw new Error(`Missing value for --state-file. ${usage}`);

      stateFile = value;
    } else {
      throw new Error(`Unknown argument: ${arg}. ${usage}`);
    }
  }

  return { dryRun, stateFile };
}

function formatRunSummary(result: ReapOrphanPreviewsResult): string {
  const parts = [
    `cleaned=${result.cleanedStages.length}`,
    `failed=${result.failures.length}`,
    `stuck=${result.stuckFailures.length}`,
    `deferred=${result.deferredStages.length}`,
    `skipped=${result.skippedStages.length}`,
  ];

  if (result.stuckFailures.length > 0) {
    parts.push(`stuckStages=${result.stuckFailures.map((item) => item.stage).join(",")}`);
  } else if (result.failures.length > 0) {
    parts.push(`failedStages=${result.failures.map((item) => item.stage).join(",")}`);
  }

  return sanitizeOutputValue(parts.join(" ")).slice(0, 500);
}

function writeRunOutputs(
  result: ReapOrphanPreviewsResult,
  env: Readonly<Record<string, string | undefined>>,
): void {
  if (env.GITHUB_OUTPUT) {
    const lines = [
      `needs_attention=${String(result.needsAttention)}`,
      `summary=${formatRunSummary(result)}`,
      `cleaned_count=${result.cleanedStages.length}`,
      `deferred_count=${result.deferredStages.length}`,
      `failed_stages=${sanitizeOutputValue(result.failures.map((item) => item.stage).join(","))}`,
      `stuck_stages=${sanitizeOutputValue(result.stuckFailures.map((item) => item.stage).join(","))}`,
    ];

    appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }

  if (!env.GITHUB_STEP_SUMMARY) return;

  const lines: string[] = [
    `### Orphan Preview Cleanup${result.dryRun ? " (Dry Run)" : ""}`,
    "",
    `- **Open PRs:** ${result.openPrCount}`,
    `- **Preview stages discovered:** ${result.discoveredStages.length}`,
    `- **Confirmed closed-PR orphans:** ${result.confirmedOrphans.length}`,
    `- **Cleaned:** ${result.cleanedStages.length}`,
    `- **Deferred (soft time budget):** ${result.deferredStages.length}`,
    `- **Failures:** ${result.failures.length}`,
    `- **Stuck failures (>= 3 days):** ${result.stuckFailures.length}`,
  ];

  if (result.confirmedOrphans.length > 0) {
    lines.push("", "#### Confirmed Orphans");

    for (const orphan of result.confirmedOrphans) {
      lines.push(
        `- \`${orphan.stage}\`: branch=${String(orphan.hasBranch)}, workers=${orphan.workers.length}, buckets=${orphan.buckets.length}`,
      );
    }
  }

  if (result.deferredStages.length > 0) {
    lines.push("", "#### Deferred Stages (Soft Time Budget)");

    for (const stage of result.deferredStages) lines.push(`- \`${stage}\``);
  }

  if (result.failures.length > 0) {
    lines.push("", "#### Failures");

    for (const failure of result.failures) {
      const since = new Date(failure.firstFailedAt).toISOString();
      const stuckNote = failure.stuck ? " [STUCK >= 3d]" : "";
      lines.push(`- \`${failure.stage}\` (failing since ${since}${stuckNote}): ${failure.error}`);
    }
  }

  appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}

function loadDeployEnv(env: Readonly<Record<string, string | undefined>>): typeof DeployEnv.Type {
  const raw = env.JUNKYARD_DEPLOY_ENV_JSON;

  if (!raw) throw new Error("JUNKYARD_DEPLOY_ENV_JSON is required.");

  const parsed = Schema.decodeUnknownSync(DeployEnv)(JSON.parse(raw));

  if (env.GITHUB_ACTIONS === "true") {
    for (const [key, value] of Object.entries(parsed)) {
      if (value.length >= 6 && SENSITIVE_KEY.test(key)) {
        process.stdout.write(`::add-mask::${value}\n`);
      }
    }
  }

  return parsed;
}

export async function runCleanupOrphanPreviewsCli(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  overrides: Partial<
    Pick<
      ReapOrphanPreviewsOptions,
      | "concurrency"
      | "maxDurationMs"
      | "stuckThresholdMs"
      | "maxAttempts"
      | "retryDelayMs"
      | "fetchImpl"
      | "sleepImpl"
      | "randomImpl"
      | "now"
      | "runDestroyPreview"
      | "log"
    >
  > = {},
): Promise<ReapOrphanPreviewsResult> {
  const { dryRun, stateFile } = parseCliArgs(args);
  const repo = env.GITHUB_REPOSITORY?.trim() || "AugusDogus/junkyard-index";
  const githubToken = env.GH_TOKEN?.trim();
  const planetScaleToken = env.PLANETSCALE_PREVIEW_TOKEN?.trim();

  if (!githubToken) throw new Error("GH_TOKEN is required.");

  if (!planetScaleToken) throw new Error("PLANETSCALE_PREVIEW_TOKEN is required.");

  const deployEnv = loadDeployEnv(env);
  const cloudflareAccountId = deployEnv.CLOUDFLARE_ACCOUNT_ID?.trim();
  const cloudflareApiToken = deployEnv.CLOUDFLARE_API_TOKEN?.trim();

  if (!cloudflareAccountId || !cloudflareApiToken) {
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required in JUNKYARD_DEPLOY_ENV_JSON.",
    );
  }

  const log = overrides.log ?? defaultLog;

  const result = await reapOrphanPreviews({
    repo,
    githubToken,
    planetScaleToken,
    cloudflareAccountId,
    cloudflareApiToken,
    dryRun,
    priorFailureState: loadFailureState(stateFile, log),
    ...overrides,
    log,
  });

  if (!dryRun) saveFailureState(stateFile, result.failureState);

  writeRunOutputs(result, env);

  if (result.shouldFailRun) {
    throw new Error(
      `Orphan preview cleanup has ${result.stuckFailures.length} stage(s) failing >= 3 days: ${result.stuckFailures.map((item) => `${item.stage} (${item.error})`).join(", ")}`,
    );
  }

  if (result.needsAttention) {
    log(
      `Exiting 0 with needs_attention=true (${formatRunSummary(result)}); ops webhook will report leftover/failing stages.`,
    );
  }

  return result;
}

if (import.meta.main) {
  await runCleanupOrphanPreviewsCli(process.argv.slice(2), process.env);
}
