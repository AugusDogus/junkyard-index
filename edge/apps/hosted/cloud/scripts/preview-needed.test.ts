import { expect, test } from "bun:test";
import {
  decidePreviewForPullRequest,
  evaluatePreviewNeed,
  isPreviewSkipEligiblePath,
} from "./preview-needed.ts";

test("skips preview when every changed file is docs, agent/editor config, or non-site media", () => {
  const decision = evaluatePreviewNeed([
    "docs/runbooks/vinplus-ingestion.md",
    "docs/runbooks/boat-reader.md",
    "README.md",
    "AGENTS.md",
    "CLAUDE.md",
    "DESIGN.md",
    ".agents/skills/seo-audit/SKILL.md",
    "edge/.agents/skills/install-anti-slop/SKILL.md",
    ".codex/config.toml",
    ".cursor/mcp.json",
    "media/junkyard-index-icon.png",
  ]);

  expect(decision.needed).toBe(false);
  expect(decision.changedFileCount).toBe(11);
});

test("skips preview for test-only PRs anywhere in the repo including inside edge/", () => {
  const decision = evaluatePreviewNeed([
    "edge/apps/hosted/cloud/web/src/implementation/search/vehicle-card.test.tsx",
    "edge/apps/hosted/cloud/src/bounties/store.test.ts",
    "edge/apps/hosted/cloud/src/bounties/escrow.tear.ts",
    "edge/apps/hosted/cloud/web/src/implementation/search/guest-search.system.ts",
    "edge/apps/hosted/cloud/scripts/preview-needed.test.ts",
    "edge/apps/marketing/src/content/social-card.test.ts",
    "edge/packages/search/src/search.spec.ts",
    "edge/packages/search/src/search.spec.tsx",
    "edge/packages/search/src/__tests__/helper.ts",
    "edge/packages/search/test/search-inventory.ts",
    "edge/apps/hosted/cloud/src/bounties/bounty-test-fixtures.ts",
    "edge/apps/hosted/cloud/src/bounties/bounty-test-fixtures/sample.json.gz",
    "edge/packages/crawlers/src/alshned/archive.test.ts",
    "src/server/ingestion/alln1-soak.test-support.ts",
    "tests/browser/crawl-origin-guard.test.ts",
    "tests/browser/browser-page.ts",
  ]);

  expect(decision.needed).toBe(false);
  expect(decision.changedFileCount).toBe(16);
});

test("skips preview for root crawler, boat-reader, and verified non-site root scripts", () => {
  const decision = evaluatePreviewNeed([
    "edge/packages/crawlers/src/sources/vinplus.ts",
    "edge/packages/crawlers/src/sources/vinplus.test.ts",
    "edge/packages/crawlers/src/platforms/vinplus.ts",
    "edge/packages/crawlers/src/engine/runner.ts",
    "edge/packages/crawlers/src/testing/fixtures.ts",
    "edge/packages/crawlers/package.json",
    "src/server/ingestion/vinplus-scraper.ts",
    "src/lib/yard-website.ts",
    "src/lib/db.ts",
    "scripts/boat-reader/server.py",
    "scripts/boat-reader/setup.sh",
    "scripts/ingestion-container/Dockerfile",
    "scripts/ingestion-container/run.ts",
    "scripts/ingestion-http-worker/worker.ts",
    "scripts/walkthrough/guest-flows.ts",
    "scripts/block-external-test-network.ts",
    "scripts/refresh-byot-directory.ts",
    "scripts/store-urgiis-census-seed.ts",
    "scripts/verify-test-shards.ts",
  ]);

  expect(decision.needed).toBe(false);
  expect(decision.changedFileCount).toBe(19);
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

test("builds preview for mixed PRs with many skipped files plus one site, migration, schema, worker, lockfile, or workflow file", () => {
  const skippedBatch = [
    "docs/runbooks/boat-reader.md",
    "README.md",
    "AGENTS.md",
    ".agents/skills/seo-audit/SKILL.md",
    "media/junkyard-index-icon.png",
    "tests/browser/crawl-origin-guard.test.ts",
    "edge/apps/hosted/cloud/web/src/implementation/search/vehicle-card.test.tsx",
    "edge/apps/hosted/cloud/src/bounties/store.test.ts",
    "edge/apps/hosted/cloud/src/bounties/escrow.tear.ts",
    "scripts/boat-reader/server.py",
  ];

  const mustBuildPaths = [
    "edge/apps/hosted/cloud/src/migrations/bounty-board.ts",
    "edge/apps/hosted/cloud/src/migrations/search-vehicle-specs.ts",
    "edge/apps/hosted/cloud/src/migrate.ts",
    "edge/apps/hosted/cloud/src/marketing.ts",
    "edge/apps/hosted/cloud/src/account/auth-handler.ts",
    "edge/apps/hosted/cloud/src/ingestion/schedule.ts",
    "edge/apps/hosted/cloud/scripts/preview-needed.ts",
    "edge/apps/hosted/cloud/scripts/ci-deploy.ts",
    "edge/apps/hosted/cloud/alchemy.run.ts",
    "edge/apps/hosted/cloud/alchemy.parallel.ts",
    "edge/apps/marketing/src/pages/index.astro",
    "edge/apps/marketing/src/content/guide.md",
    "edge/apps/marketing/src/content/guides/foo.md",
    "edge/apps/marketing/src/content/guides/foo.mdx",
    "edge/apps/marketing/src/components/stand-in/model-spec.ts",
    "edge/apps/marketing/src/pages/foo.test.ts",
    "edge/apps/hosted/cloud/web/src/implementation/routes/bounties.test.tsx",
    "edge/packages/search/src/index.ts",
    "edge/packages/inventory/src/yard.ts",
    "edge/packages/inventory/src/vehicle-specs.ts",
    "edge/packages/email/src/compile.tsx",
    "edge/packages/oracles/src/index.ts",
    "edge/packages/crawlers-extra/src/index.ts",
    "edge/package.json",
    "edge/bun.lock",
    "edge/patches/alchemy@2.0.0-beta.80.patch",
    ".github/workflows/preview.yml",
    ".github/workflows/preview-cleanup.yml",
    "schema.ts",
    "package.json",
    "bun.lock",
    "scripts/new-unknown-script.ts",
    "unknown/new-dir/file.ts",
    "docs-extra/note.md",
    "../escape/docs/foo.md",
    "/docs/leading-slash.md",
    "",
  ];

  for (const path of mustBuildPaths) {
    expect(isPreviewSkipEligiblePath(path)).toBe(false);

    const decision = evaluatePreviewNeed([...skippedBatch, path]);
    expect(decision.needed).toBe(true);
    expect(decision.changedFileCount).toBe(skippedBatch.length + 1);

    if (decision.needed) {
      expect(decision.triggeringFiles).toEqual([path]);
    }
  }
});

test("normalizes leading ./ and Windows separators safely", () => {
  expect(isPreviewSkipEligiblePath("./edge/packages/crawlers/src/sources/a.ts")).toBe(true);
  expect(isPreviewSkipEligiblePath("docs\\runbooks\\vinplus.md")).toBe(true);
  expect(
    isPreviewSkipEligiblePath(
      "edge\\apps\\hosted\\cloud\\web\\src\\implementation\\search\\vehicle-card.test.tsx",
    ),
  ).toBe(true);
  expect(isPreviewSkipEligiblePath("./edge/apps/hosted/cloud/src/api.ts")).toBe(false);
  expect(isPreviewSkipEligiblePath("./edge/apps/marketing/src/pages/foo.test.ts")).toBe(false);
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

test("decidePreviewForPullRequest builds preview on renames from skipped to site path and skips on skipped-to-skipped renames", async () => {
  const intoSite = await decidePreviewForPullRequest({
    repo: "AugusDogus/junkyard-index",
    prNumber: 1298,
    token: "ghs_test",
    fetchImpl: async () =>
      Response.json([
        {
          filename: "edge/apps/hosted/cloud/src/bounties/helper.ts",
          previous_filename: "edge/apps/hosted/cloud/src/bounties/helper.test.ts",
        },
      ]),
  });

  expect(intoSite.needed).toBe(true);

  if (intoSite.needed) {
    expect(intoSite.triggeringFiles).toEqual(["edge/apps/hosted/cloud/src/bounties/helper.ts"]);
  }

  const skippedRename = await decidePreviewForPullRequest({
    repo: "AugusDogus/junkyard-index",
    prNumber: 1299,
    token: "ghs_test",
    fetchImpl: async () =>
      Response.json([
        {
          filename: "edge/apps/hosted/cloud/src/bounties/renamed.test.ts",
          previous_filename: "edge/apps/hosted/cloud/src/bounties/old.test.ts",
        },
      ]),
  });

  expect(skippedRename.needed).toBe(false);
  expect(skippedRename.changedFileCount).toBe(2);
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
