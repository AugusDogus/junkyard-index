import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { Schema } from "effect";
import {
  cleanupPreviewSiteBuckets,
  isPreviewSiteBucketForStage,
} from "./cleanup-preview-buckets.ts";
import { deletePreviewBranch } from "./preview-branch.ts";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_PLANETSCALE_API_BASE = "https://api.planetscale.com/v1";
const DEFAULT_CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
const DEFAULT_PLANETSCALE_ORG = "whisp";
const DEFAULT_PLANETSCALE_DATABASE = "junkyard-index-rewrite";

const MAX_PAGES = 50;
const PER_PAGE = 100;
const R2_BUCKETS_PER_PAGE = 1000;

const PREVIEW_STAGE_RE = /^pr-(\d+)$/u;
const PREVIEW_API_WORKER_RE = /^junkyard-index-rewrite-api-(pr-\d+)(?:-[a-z0-9]+)?$/u;
const PREVIEW_BUCKET_RE = /^junkyard-index-rewrite-[a-z0-9]+-(pr-\d+)-[a-z0-9]+$/u;
const SENSITIVE_KEY = /(?:SECRET|TOKEN|PASSWORD|KEY|DATABASE_URL|PROXY_URL|DSN)/iu;

const DeployEnv = Schema.Record(Schema.String, Schema.String);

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

export interface ReapOrphanPreviewsOptions {
  readonly repo: string;
  readonly githubToken: string;
  readonly planetScaleToken: string;
  readonly cloudflareAccountId: string;
  readonly cloudflareApiToken: string;
  readonly dryRun: boolean;
  readonly githubApiBase?: string | undefined;
  readonly planetScaleApiBase?: string | undefined;
  readonly planetScaleOrg?: string | undefined;
  readonly planetScaleDatabase?: string | undefined;
  readonly cloudflareApiBase?: string | undefined;
  readonly fetchImpl?: FetchFn | undefined;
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
  readonly failures: readonly { readonly stage: string; readonly error: string }[];
}

export interface CollectPreviewResourcesInput {
  readonly branches: readonly string[];
  readonly workers: readonly string[];
  readonly buckets: readonly string[];
}

interface RepoSlug {
  readonly owner: string;
  readonly name: string;
}

const defaultFetch: FetchFn = (input, init) => fetch(input, init);
const defaultLog: LogFn = (message) => process.stdout.write(`${message}\n`);

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function normalizeBase(base: string | undefined, fallback: string): string {
  return (base ?? fallback).replace(/\/+$/u, "");
}

function parseRepoSlug(repo: string): RepoSlug {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(repo.trim());

  if (!match?.[1] || !match[2]) throw new Error(`Invalid GitHub repository slug: ${repo}`);

  return { owner: match[1], name: match[2] };
}

async function readErrorBody(response: Response): Promise<string> {
  return (await response.text().catch(() => "")).trim().slice(0, 400);
}

function githubHeaders(token: string) {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
}

/**
 * Strictly parse a canonical preview stage (`pr-<positive-integer>`).
 * Rejects `main`, `measure-save`, `production`, and every non-preview name.
 */
export function parsePreviewStage(stage: string): PreviewStage | null {
  const match = PREVIEW_STAGE_RE.exec(stage);

  if (!match?.[1]) return null;

  const prNumber = Number.parseInt(match[1], 10);

  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return null;

  if (stage !== `pr-${prNumber}`) return null;

  return { stage, prNumber };
}

export function extractPreviewBranchStage(branchName: string): PreviewStage | null {
  return parsePreviewStage(branchName);
}

export function extractPreviewWorkerStage(workerName: string): PreviewStage | null {
  const match = PREVIEW_API_WORKER_RE.exec(workerName);

  return match?.[1] ? parsePreviewStage(match[1]) : null;
}

export function extractPreviewBucketStage(bucketName: string): PreviewStage | null {
  const match = PREVIEW_BUCKET_RE.exec(bucketName);

  if (!match?.[1]) return null;

  const parsed = parsePreviewStage(match[1]);

  return parsed && isPreviewSiteBucketForStage(bucketName, parsed.stage) ? parsed : null;
}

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
    .toSorted((a, b) => a.prNumber - b.prNumber)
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
  fetchImpl: FetchFn,
): Promise<ReadonlySet<number>> {
  const slug = parseRepoSlug(repo);

  if (token.trim().length === 0) {
    throw new Error("GH_TOKEN is required to list open pull requests.");
  }

  const openPrNumbers = new Set<number>();

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${apiBase}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.name)}/pulls?state=open&per_page=${PER_PAGE}&page=${page}`;
    const response = await fetchImpl(url, { headers: githubHeaders(token) });

    if (!response.ok) {
      throw new Error(
        `Failed to list open pull requests (page ${page}): HTTP ${response.status} ${await readErrorBody(response)}`,
      );
    }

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
  fetchImpl: FetchFn,
): Promise<"open" | "closed"> {
  const slug = parseRepoSlug(repo);

  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid pull request number: ${String(prNumber)}`);
  }

  if (token.trim().length === 0) {
    throw new Error("GH_TOKEN is required to confirm pull request state.");
  }

  const url = `${apiBase}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.name)}/pulls/${prNumber}`;
  const response = await fetchImpl(url, { headers: githubHeaders(token) });

  if (!response.ok) {
    throw new Error(
      `Failed to confirm PR #${prNumber} state: HTTP ${response.status} ${await readErrorBody(response)}`,
    );
  }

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
  fetchImpl: FetchFn,
): Promise<readonly string[]> {
  if (!token.includes(":")) {
    throw new Error("PLANETSCALE_PREVIEW_TOKEN must be formatted as '<token_id>:<token>'.");
  }

  const branches: string[] = [];

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${apiBase}/organizations/${encodeURIComponent(org)}/databases/${encodeURIComponent(database)}/branches?per_page=${PER_PAGE}&page=${page}`;

    const response = await fetchImpl(url, {
      headers: { authorization: token, accept: "application/json" },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to list PlanetScale branches (page ${page}): HTTP ${response.status} ${await readErrorBody(response)}`,
      );
    }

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
  fetchImpl: FetchFn,
): Promise<readonly string[]> {
  const url = `${apiBase}/accounts/${encodeURIComponent(accountId)}/workers/scripts`;

  const response = await fetchImpl(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });

  if (!response.ok) {
    throw new Error(
      `Failed to list Cloudflare Workers: HTTP ${response.status} ${await readErrorBody(response)}`,
    );
  }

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
  fetchImpl: FetchFn,
): Promise<readonly string[]> {
  const buckets: string[] = [];
  let startAfter: string | undefined;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = new URL(`${apiBase}/accounts/${encodeURIComponent(accountId)}/r2/buckets`);
    url.searchParams.set("per_page", String(R2_BUCKETS_PER_PAGE));

    if (startAfter !== undefined) url.searchParams.set("start_after", startAfter);

    const response = await fetchImpl(url.toString(), {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to list Cloudflare R2 buckets (page ${page}): HTTP ${response.status} ${await readErrorBody(response)}`,
      );
    }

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

  const result = spawnSync("bun", ["run", "deploy:ci", "destroy-preview", stage], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
  });

  if (result.status !== 0) {
    return Promise.reject(
      new Error(`destroy-preview ${stage} exited with status ${result.status ?? 1}.`),
    );
  }

  return Promise.resolve();
}

export async function reapOrphanPreviews(
  options: ReapOrphanPreviewsOptions,
): Promise<ReapOrphanPreviewsResult> {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const log = options.log ?? defaultLog;
  const runDestroyPreview = options.runDestroyPreview ?? defaultRunDestroyPreview;
  const githubApiBase = normalizeBase(options.githubApiBase, DEFAULT_GITHUB_API_BASE);
  const psApiBase = normalizeBase(options.planetScaleApiBase, DEFAULT_PLANETSCALE_API_BASE);
  const cfApiBase = normalizeBase(options.cloudflareApiBase, DEFAULT_CLOUDFLARE_API_BASE);
  const psOrg = options.planetScaleOrg ?? DEFAULT_PLANETSCALE_ORG;
  const psDatabase = options.planetScaleDatabase ?? DEFAULT_PLANETSCALE_DATABASE;

  // Fail closed: never inspect or delete anything if GitHub open-PR lookup fails.
  const openPrNumbers = await listOpenPullRequestNumbers(
    options.repo,
    options.githubToken,
    githubApiBase,
    fetchImpl,
  );

  log(`Found ${openPrNumbers.size} open pull request(s) in ${options.repo}.`);

  const [branches, workers, buckets] = await Promise.all([
    listPlanetScaleBranches(options.planetScaleToken, psApiBase, psOrg, psDatabase, fetchImpl),
    listCloudflareWorkers(
      options.cloudflareAccountId,
      options.cloudflareApiToken,
      cfApiBase,
      fetchImpl,
    ),
    listCloudflareR2Buckets(
      options.cloudflareAccountId,
      options.cloudflareApiToken,
      cfApiBase,
      fetchImpl,
    ),
  ]);

  const discoveredStages = collectPreviewResources({ branches, workers, buckets });
  const confirmedOrphans: PreviewStageResources[] = [];
  const skippedStages: { readonly stage: string; readonly reason: string }[] = [];
  const cleanedStages: string[] = [];
  const failures: { readonly stage: string; readonly error: string }[] = [];

  for (const resource of discoveredStages) {
    if (parsePreviewStage(resource.stage) === null) {
      skippedStages.push({ stage: resource.stage, reason: "Invalid preview stage format" });
      continue;
    }

    if (openPrNumbers.has(resource.prNumber)) {
      skippedStages.push({ stage: resource.stage, reason: "PR is open" });
      continue;
    }

    // Re-check GitHub immediately before tearing down this stage to prevent
    // TOCTOU deletion if a PR was reopened while an earlier stage was destroying.
    let state: "open" | "closed";

    try {
      state = await fetchPullRequestState(
        options.repo,
        resource.prNumber,
        options.githubToken,
        githubApiBase,
        fetchImpl,
      );
    } catch (cause: unknown) {
      const msg = errorMessage(cause);
      log(`Refusing to delete ${resource.stage}: ${msg}`);
      failures.push({ stage: resource.stage, error: msg });
      continue;
    }

    if (state !== "closed") {
      skippedStages.push({ stage: resource.stage, reason: "PR is open on re-check" });
      continue;
    }

    confirmedOrphans.push(resource);

    if (options.dryRun) {
      log(
        `[dry-run] Would reap ${resource.stage} (branch=${String(resource.hasBranch)}, workers=${resource.workers.length}, buckets=${resource.buckets.length})`,
      );
      continue;
    }

    log(
      `Reaping confirmed closed-PR preview ${resource.stage} (branch=${String(resource.hasBranch)}, workers=${resource.workers.length}, buckets=${resource.buckets.length})`,
    );

    const stageErrors: string[] = [];

    try {
      await runDestroyPreview(resource.stage);

      if (resource.workers.length > 0) {
        try {
          const remainingWorkers = new Set(
            await listCloudflareWorkers(
              options.cloudflareAccountId,
              options.cloudflareApiToken,
              cfApiBase,
              fetchImpl,
            ),
          );

          const surviving = resource.workers.filter((worker) => remainingWorkers.has(worker));

          if (surviving.length > 0) {
            stageErrors.push(
              `Leftover preview Worker(s) survived destroy-preview: ${surviving.join(", ")}`,
            );
          }
        } catch (verifyCause: unknown) {
          stageErrors.push(`Failed to verify preview Worker removal: ${errorMessage(verifyCause)}`);
        }
      }
    } catch (cause: unknown) {
      const msg = errorMessage(cause);
      log(`destroy-preview ${resource.stage} failed: ${msg}`);
      stageErrors.push(msg);

      if (resource.buckets.length > 0 || resource.hasBranch) {
        let fallbackState: "open" | "closed" | null = null;

        try {
          fallbackState = await fetchPullRequestState(
            options.repo,
            resource.prNumber,
            options.githubToken,
            githubApiBase,
            fetchImpl,
          );
        } catch (recheckCause: unknown) {
          const recheckMsg = errorMessage(recheckCause);
          log(`Skipping fallback deletes for ${resource.stage}: ${recheckMsg}`);
          stageErrors.push(recheckMsg);
        }

        if (fallbackState === "open") {
          log(`Skipping fallback deletes for ${resource.stage}: PR is open on re-check.`);
        } else if (fallbackState === "closed") {
          log(`Running direct R2/PlanetScale fallback for ${resource.stage}...`);

          if (resource.buckets.length > 0) {
            try {
              await cleanupPreviewSiteBuckets(resource.stage, {
                accountId: options.cloudflareAccountId,
                apiToken: options.cloudflareApiToken,
                apiBase: cfApiBase,
                fetchImpl,
                log,
              });
            } catch (fallbackCause: unknown) {
              stageErrors.push(errorMessage(fallbackCause));
            }
          }

          if (resource.hasBranch) {
            try {
              await deletePreviewBranch(options.planetScaleToken, resource.stage, {
                apiBase: psApiBase,
                org: psOrg,
                database: psDatabase,
                fetchImpl,
                log,
              });
            } catch (fallbackCause: unknown) {
              stageErrors.push(errorMessage(fallbackCause));
            }
          }
        }
      }
    }

    if (stageErrors.length === 0) {
      cleanedStages.push(resource.stage);
    } else {
      failures.push({ stage: resource.stage, error: stageErrors.join("; ") });
    }
  }

  return {
    dryRun: options.dryRun,
    openPrCount: openPrNumbers.size,
    discoveredStages,
    confirmedOrphans,
    skippedStages,
    cleanedStages,
    failures,
  };
}

function loadDeployEnv(): typeof DeployEnv.Type {
  const raw = process.env.JUNKYARD_DEPLOY_ENV_JSON;

  if (!raw) throw new Error("JUNKYARD_DEPLOY_ENV_JSON is required.");

  const env = Schema.decodeUnknownSync(DeployEnv)(JSON.parse(raw));

  if (process.env.GITHUB_ACTIONS === "true") {
    for (const [key, value] of Object.entries(env)) {
      if (value.length >= 6 && SENSITIVE_KEY.test(key)) {
        process.stdout.write(`::add-mask::${value}\n`);
      }
    }
  }

  return env;
}

function writeStepSummary(result: ReapOrphanPreviewsResult): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;

  if (!summaryPath) return;

  const lines: string[] = [
    `### Orphan Preview Cleanup${result.dryRun ? " (Dry Run)" : ""}`,
    "",
    `- **Open PRs:** ${result.openPrCount}`,
    `- **Preview stages discovered:** ${result.discoveredStages.length}`,
    `- **Confirmed closed-PR orphans:** ${result.confirmedOrphans.length}`,
    `- **Cleaned:** ${result.cleanedStages.length}`,
    `- **Failures:** ${result.failures.length}`,
  ];

  if (result.confirmedOrphans.length > 0) {
    lines.push("", "#### Confirmed Orphans");

    for (const orphan of result.confirmedOrphans) {
      lines.push(
        `- \`${orphan.stage}\`: branch=${String(orphan.hasBranch)}, workers=${orphan.workers.length}, buckets=${orphan.buckets.length}`,
      );
    }
  }

  if (result.failures.length > 0) {
    lines.push("", "#### Failures");

    for (const failure of result.failures) {
      lines.push(`- \`${failure.stage}\`: ${failure.error}`);
    }
  }

  appendFileSync(summaryPath, `${lines.join("\n")}\n`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let dryRun = false;

  for (const arg of args) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else {
      throw new Error(
        `Unknown argument: ${arg}. Usage: bun scripts/cleanup-orphan-previews.ts [--dry-run]`,
      );
    }
  }

  const repo = process.env.GITHUB_REPOSITORY?.trim() || "AugusDogus/junkyard-index";
  const githubToken = process.env.GH_TOKEN?.trim();
  const planetScaleToken = process.env.PLANETSCALE_PREVIEW_TOKEN?.trim();

  if (!githubToken) throw new Error("GH_TOKEN is required.");

  if (!planetScaleToken) throw new Error("PLANETSCALE_PREVIEW_TOKEN is required.");

  const deployEnv = loadDeployEnv();
  const cloudflareAccountId = deployEnv.CLOUDFLARE_ACCOUNT_ID?.trim();
  const cloudflareApiToken = deployEnv.CLOUDFLARE_API_TOKEN?.trim();

  if (!cloudflareAccountId || !cloudflareApiToken) {
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required in JUNKYARD_DEPLOY_ENV_JSON.",
    );
  }

  const result = await reapOrphanPreviews({
    repo,
    githubToken,
    planetScaleToken,
    cloudflareAccountId,
    cloudflareApiToken,
    dryRun,
  });

  writeStepSummary(result);

  if (result.failures.length > 0) {
    throw new Error(
      `Orphan preview cleanup encountered ${result.failures.length} failure(s): ${result.failures.map((item) => `${item.stage} (${item.error})`).join(", ")}`,
    );
  }
}

if (import.meta.main) {
  await main();
}
