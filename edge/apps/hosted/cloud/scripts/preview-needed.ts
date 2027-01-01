import { appendFileSync } from "node:fs";
import { Schema } from "effect";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const MAX_PR_FILE_PAGES = 30;
const PER_PAGE = 100;

const SKIP_ELIGIBLE_PREFIXES = [
  // Crawler and ingestion internals not bundled into site Workers
  "edge/packages/crawlers/src/sources/",
  "edge/packages/crawlers/src/platforms/",
  "edge/packages/crawlers/src/engine/",
  "edge/packages/crawlers/src/testing/",
  "src/server/ingestion/",
  "src/lib/",
  "scripts/ingestion-container/",
  "scripts/ingestion-http-worker/",
  "scripts/boat-reader/",
  "scripts/walkthrough/",
  // Docs, agent/editor config, and non-site repository media
  "docs/",
  ".agents/",
  "edge/.agents/",
  ".codex/",
  ".cursor/",
  "media/",
  // Dedicated test directories outside file-based routers
  "tests/",
  "edge/packages/search/test/",
] as const;

const SKIP_ELIGIBLE_EXACT_PATHS = new Set([
  "edge/packages/crawlers/package.json",
  "scripts/block-external-test-network.ts",
  "scripts/refresh-byot-directory.ts",
  "scripts/store-urgiis-census-seed.ts",
  "scripts/verify-test-shards.ts",
]);

// File-based router directories compile matching files into live routes, so even
// test-named files placed here fail safe to needed=true.
const ROUTE_DIRECTORY_PREFIXES = [
  "edge/apps/marketing/src/pages/",
  "edge/apps/hosted/cloud/web/src/implementation/routes/",
] as const;

const ROOT_MARKDOWN_RE = /^[^/]+\.md$/iu;

const TEST_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec|tear|system|test-support)\.[cm]?[jt]sx?$/iu;

const TEST_FIXTURES_RE = /(?:^|\/)[^/]+-test-fixtures(?:\/|(?:\.[a-z0-9]+)+$)/iu;

const TESTS_DIR_RE = /(?:^|\/)__tests__\//u;

const PullRequestFilesResponse = Schema.Array(
  Schema.Struct({
    filename: Schema.NonEmptyString,
    previous_filename: Schema.optionalKey(Schema.String),
  }),
);

export type PreviewNeedDecision =
  | {
      readonly needed: false;
      readonly reason: string;
      readonly changedFileCount: number;
    }
  | {
      readonly needed: true;
      readonly reason: string;
      readonly changedFileCount: number;
      readonly triggeringFiles: readonly string[];
    };

export type FetchChangedFilesResult =
  | { readonly ok: true; readonly files: readonly string[] }
  | { readonly ok: false; readonly reason: string };

export interface FetchPullRequestFilesOptions {
  readonly apiBase?: string | undefined;
  readonly fetchImpl?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
}

export interface DecidePreviewForPullRequestInput extends FetchPullRequestFilesOptions {
  readonly repo: string;
  readonly prNumber: number;
  readonly token: string;
}

function failSafe(reason: string): FetchChangedFilesResult {
  return { ok: false, reason: `${reason}; building preview fail-safe.` };
}

function normalizeRepoPath(rawPath: string): string | null {
  const cleaned = rawPath.trim().replaceAll("\\", "/").replace(/^\.\//u, "");

  if (cleaned.length === 0 || cleaned.startsWith("/")) return null;

  if (cleaned.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }

  return cleaned;
}

function isTestArtifactPath(normalized: string): boolean {
  if (ROUTE_DIRECTORY_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return false;
  }

  return (
    TEST_FILE_RE.test(normalized) ||
    TEST_FIXTURES_RE.test(normalized) ||
    TESTS_DIR_RE.test(normalized)
  );
}

/**
 * Return whether a single changed file path is strictly outside the site preview
 * surface (docs, tests, or non-site crawler/tooling). Unknown or site paths return false.
 */
export function isPreviewSkipEligiblePath(rawPath: string): boolean {
  const normalized = normalizeRepoPath(rawPath);

  if (normalized === null) return false;

  return (
    SKIP_ELIGIBLE_EXACT_PATHS.has(normalized) ||
    SKIP_ELIGIBLE_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    ROOT_MARKDOWN_RE.test(normalized) ||
    isTestArtifactPath(normalized)
  );
}

/**
 * Decide whether a PR needs a full Cloudflare + PlanetScale preview deployment.
 * Fails safe to `needed: true` on empty input or any path that may affect the site or database.
 */
export function evaluatePreviewNeed(changedFiles: readonly string[]): PreviewNeedDecision {
  if (changedFiles.length === 0) {
    return {
      needed: true,
      reason: "No changed files detected; building preview fail-safe.",
      changedFileCount: 0,
      triggeringFiles: [],
    };
  }

  const triggeringFiles = changedFiles.filter((file) => !isPreviewSkipEligiblePath(file));

  if (triggeringFiles.length > 0) {
    return {
      needed: true,
      reason: `${triggeringFiles.length} of ${changedFiles.length} changed file(s) may affect the site preview.`,
      changedFileCount: changedFiles.length,
      triggeringFiles,
    };
  }

  return {
    needed: false,
    reason: `All ${changedFiles.length} changed file(s) are docs, tests, or non-site crawler/tooling only.`,
    changedFileCount: changedFiles.length,
  };
}

export async function fetchPullRequestChangedFiles(
  repo: string,
  prNumber: number,
  token: string,
  options: FetchPullRequestFilesOptions = {},
): Promise<FetchChangedFilesResult> {
  const repoMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(repo.trim());

  if (!repoMatch?.[1] || !repoMatch[2]) return failSafe(`Invalid GITHUB_REPOSITORY '${repo}'`);

  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    return failSafe(`Invalid PR number '${String(prNumber)}'`);
  }

  if (token.trim().length === 0) return failSafe("GH_TOKEN is missing");

  const apiBase = (options.apiBase ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/u, "");
  const fetchImpl = options.fetchImpl ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const files = new Set<string>();

  for (let page = 1; page <= MAX_PR_FILE_PAGES; page += 1) {
    const url = `${apiBase}/repos/${encodeURIComponent(repoMatch[1])}/${encodeURIComponent(repoMatch[2])}/pulls/${prNumber}/files?per_page=${PER_PAGE}&page=${page}`;
    let response: Response;

    try {
      response = await fetchImpl(url, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
        },
      });
    } catch (cause: unknown) {
      return failSafe(
        `GitHub PR files lookup failed (${cause instanceof Error ? cause.message : String(cause)})`,
      );
    }

    if (!response.ok) return failSafe(`GitHub PR files lookup returned HTTP ${response.status}`);

    let items: typeof PullRequestFilesResponse.Type;

    try {
      items = Schema.decodeUnknownSync(PullRequestFilesResponse)(await response.json());
    } catch (cause: unknown) {
      return failSafe(
        `GitHub PR files response decode failed (${cause instanceof Error ? cause.message : String(cause)})`,
      );
    }

    for (const item of items) {
      files.add(item.filename);

      if (item.previous_filename && item.previous_filename.trim().length > 0) {
        files.add(item.previous_filename);
      }
    }

    if (items.length < PER_PAGE) return { ok: true, files: [...files] };
  }

  return failSafe(`GitHub PR files lookup reached ${MAX_PR_FILE_PAGES * PER_PAGE}-file limit`);
}

export async function decidePreviewForPullRequest(
  input: DecidePreviewForPullRequestInput,
): Promise<PreviewNeedDecision> {
  const fetched = await fetchPullRequestChangedFiles(input.repo, input.prNumber, input.token, {
    apiBase: input.apiBase,
    fetchImpl: input.fetchImpl,
  });

  if (!fetched.ok) {
    return { needed: true, reason: fetched.reason, changedFileCount: 0, triggeringFiles: [] };
  }

  return evaluatePreviewNeed(fetched.files);
}

function writeGithubOutput(key: string, value: string): void {
  const outputPath = process.env.GITHUB_OUTPUT;

  if (!outputPath) return;

  appendFileSync(outputPath, `${key}=${value.replaceAll(/[\r\n]+/gu, " ").trim()}\n`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let decision: PreviewNeedDecision;

  if (args[0] === "--pr") {
    const rawPr = args[1];

    if (!rawPr || !/^\d+$/u.test(rawPr)) {
      throw new Error(`Expected positive integer after --pr, got: ${String(rawPr)}`);
    }

    const prNumber = Number.parseInt(rawPr, 10);

    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new Error(`Expected positive integer after --pr, got: ${rawPr}`);
    }

    decision = await decidePreviewForPullRequest({
      repo: process.env.GITHUB_REPOSITORY ?? "",
      prNumber,
      token: process.env.GH_TOKEN ?? "",
    });
  } else if (args[0] === "--files") {
    decision = evaluatePreviewNeed(args.slice(1));
  } else {
    throw new Error(
      "Usage: bun scripts/preview-needed.ts --pr <number> | --files <path1> [path2 ...]",
    );
  }

  writeGithubOutput("needed", decision.needed ? "true" : "false");
  writeGithubOutput("reason", decision.reason);
  process.stdout.write(`preview_needed=${String(decision.needed)} (${decision.reason})\n`);

  if (decision.needed && decision.triggeringFiles.length > 0) {
    const sample = decision.triggeringFiles.slice(0, 10);

    for (const file of sample) process.stdout.write(`  trigger: ${file}\n`);

    if (decision.triggeringFiles.length > sample.length) {
      process.stdout.write(
        `  ... and ${decision.triggeringFiles.length - sample.length} more file(s)\n`,
      );
    }
  }
}

if (import.meta.main) {
  await main();
}
