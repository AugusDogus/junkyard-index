import { expect, test } from "bun:test";
import {
  decidePreviewForPullRequest,
  evaluatePreviewNeed,
  isPreviewSkipEligiblePath,
} from "./preview-needed.ts";

test("skips preview when every changed file is crawler, ingestion, or docs-only", () => {
  const decision = evaluatePreviewNeed([
    "edge/packages/crawlers/src/sources/vinplus.ts",
    "edge/packages/crawlers/src/sources/vinplus.test.ts",
    "edge/packages/crawlers/src/platforms/vinplus.ts",
    "edge/packages/crawlers/src/engine/runner.ts",
    "edge/packages/crawlers/src/testing/fixtures.ts",
    "edge/packages/crawlers/package.json",
    "src/server/ingestion/vinplus-scraper.ts",
    "scripts/ingestion-container/run.ts",
    "scripts/ingestion-http-worker/worker.ts",
    "docs/runbooks/vinplus-ingestion.md",
    "README.md",
    "AGENTS.md",
  ]);

  expect(decision.needed).toBe(false);
  expect(decision.changedFileCount).toBe(12);
});

test("builds preview for API-bundled metadata under edge/packages/crawlers/src/ while skipping sources and package.json", () => {
  const skipped = evaluatePreviewNeed([
    "edge/packages/crawlers/src/sources/foo.ts",
    "edge/packages/crawlers/package.json",
  ]);

  expect(skipped.needed).toBe(false);

  for (const bundledPath of [
    "edge/packages/crawlers/src/inventory-vin.ts",
    "edge/packages/crawlers/src/vinplus/roster.ts",
    "edge/packages/crawlers/src/urgiis/tenant.ts",
    "edge/packages/crawlers/tsconfig.json",
  ]) {
    const decision = evaluatePreviewNeed([
      "edge/packages/crawlers/src/sources/foo.ts",
      bundledPath,
    ]);

    expect(decision.needed).toBe(true);

    if (decision.needed) {
      expect(decision.triggeringFiles).toEqual([bundledPath]);
    }
  }
});

test("builds preview fail-safe on empty file list", () => {
  const decision = evaluatePreviewNeed([]);

  expect(decision.needed).toBe(true);
  expect(decision.changedFileCount).toBe(0);
});

test("builds preview when any site, app, non-crawler package, lockfile, workflow, or unknown file changes", () => {
  const mustBuildPaths = [
    "edge/apps/hosted/cloud/src/marketing.ts",
    "edge/apps/hosted/cloud/scripts/preview-needed.ts",
    "edge/apps/marketing/src/pages/index.astro",
    "edge/apps/marketing/src/content/guide.md",
    "edge/packages/search/src/index.ts",
    "edge/packages/inventory/src/yard.ts",
    "edge/packages/oracles/src/index.ts",
    "edge/packages/crawlers-extra/src/index.ts",
    "edge/package.json",
    "edge/bun.lock",
    ".github/workflows/preview.yml",
    ".github/workflows/preview-cleanup.yml",
    "schema.ts",
    "src/lib/db.ts",
    "unknown/new-dir/file.ts",
    "docs-extra/note.md",
    "../escape/docs/foo.md",
    "/docs/leading-slash.md",
    "",
  ];

  for (const path of mustBuildPaths) {
    expect(isPreviewSkipEligiblePath(path)).toBe(false);

    const decision = evaluatePreviewNeed(["edge/packages/crawlers/src/sources/vinplus.ts", path]);
    expect(decision.needed).toBe(true);

    if (decision.needed) {
      expect(decision.triggeringFiles).toEqual([path]);
    }
  }
});

test("normalizes leading ./ and Windows separators safely", () => {
  expect(isPreviewSkipEligiblePath("./edge/packages/crawlers/src/sources/a.ts")).toBe(true);
  expect(isPreviewSkipEligiblePath("docs\\runbooks\\vinplus.md")).toBe(true);
  expect(isPreviewSkipEligiblePath("./edge/apps/hosted/cloud/src/api.ts")).toBe(false);
});

test("decidePreviewForPullRequest paginates GitHub PR files and checks previous_filename on renames", async () => {
  const page1 = Array.from({ length: 100 }, (_, index) => ({
    filename: `edge/packages/crawlers/src/sources/source-${index}.ts`,
  }));

  const page2 = [
    {
      filename: "edge/packages/crawlers/src/sources/moved.ts",
      previous_filename: "edge/apps/hosted/cloud/src/old-file.ts",
    },
  ];

  const requestedUrls: string[] = [];

  const decision = await decidePreviewForPullRequest({
    repo: "AugusDogus/junkyard-index",
    prNumber: 1263,
    token: "ghs_test",
    fetchImpl: async (url) => {
      requestedUrls.push(url);

      if (url.endsWith("page=1")) return Response.json(page1);

      if (url.endsWith("page=2")) return Response.json(page2);

      return new Response("unexpected", { status: 500 });
    },
  });

  expect(requestedUrls).toHaveLength(2);
  expect(decision.needed).toBe(true);

  if (decision.needed) {
    expect(decision.triggeringFiles).toEqual(["edge/apps/hosted/cloud/src/old-file.ts"]);
  }
});

test("decidePreviewForPullRequest skips preview for a crawler-only PR", async () => {
  const decision = await decidePreviewForPullRequest({
    repo: "AugusDogus/junkyard-index",
    prNumber: 1300,
    token: "ghs_test",
    fetchImpl: async () =>
      Response.json([
        { filename: "edge/packages/crawlers/src/sources/pullnsave.ts" },
        { filename: "docs/runbooks/pullnsave.md" },
      ]),
  });

  expect(decision.needed).toBe(false);
  expect(decision.changedFileCount).toBe(2);
});

test("decidePreviewForPullRequest fails safe to needed=true on GitHub API errors or truncation", async () => {
  const httpErrorDecision = await decidePreviewForPullRequest({
    repo: "AugusDogus/junkyard-index",
    prNumber: 1301,
    token: "ghs_test",
    fetchImpl: async () => new Response("rate limited", { status: 403 }),
  });

  expect(httpErrorDecision.needed).toBe(true);
  expect(httpErrorDecision.reason).toContain("HTTP 403");

  const networkErrorDecision = await decidePreviewForPullRequest({
    repo: "AugusDogus/junkyard-index",
    prNumber: 1302,
    token: "ghs_test",
    fetchImpl: async () => {
      throw new Error("socket hang up");
    },
  });

  expect(networkErrorDecision.needed).toBe(true);
  expect(networkErrorDecision.reason).toContain("socket hang up");

  const truncatedDecision = await decidePreviewForPullRequest({
    repo: "AugusDogus/junkyard-index",
    prNumber: 1303,
    token: "ghs_test",
    fetchImpl: async () =>
      Response.json(
        Array.from({ length: 100 }, (_, index) => ({
          filename: `docs/file-${index}.md`,
        })),
      ),
  });

  expect(truncatedDecision.needed).toBe(true);
  expect(truncatedDecision.reason).toContain("3000-file limit");
});
