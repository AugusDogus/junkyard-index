import { expect, test } from "bun:test";
import {
  collectPreviewResources,
  extractPreviewBranchStage,
  extractPreviewBucketStage,
  extractPreviewWorkerStage,
  parsePreviewStage,
  reapOrphanPreviews,
} from "./cleanup-orphan-previews.ts";

test("hard safety guard strictly matches only canonical pr-<positive-int> stages", () => {
  expect(parsePreviewStage("pr-1")).toEqual({ stage: "pr-1", prNumber: 1 });
  expect(parsePreviewStage("pr-1263")).toEqual({ stage: "pr-1263", prNumber: 1263 });

  const rejectedStages = [
    "main",
    "measure-save",
    "production",
    "parallel",
    "staging",
    "pr-",
    "pr-0",
    "pr-01",
    "pr-0123",
    "pr--1",
    "PR-123",
    "pr-123-extra",
    "my-pr-123",
    "pr-123/sub",
    "",
  ];

  for (const name of rejectedStages) {
    expect(parsePreviewStage(name)).toBeNull();
    expect(extractPreviewBranchStage(name)).toBeNull();
  }
});

test("hard safety guard extracts only api-pr-<N> workers and preview site R2 buckets", () => {
  expect(extractPreviewWorkerStage("junkyard-index-rewrite-api-pr-1263")).toEqual({
    stage: "pr-1263",
    prNumber: 1263,
  });

  expect(extractPreviewWorkerStage("junkyard-index-rewrite-api-pr-1263-ogf6mfjcwijwgivh")).toEqual({
    stage: "pr-1263",
    prNumber: 1263,
  });

  expect(
    extractPreviewBucketStage("junkyard-index-rewrite-donorphotos-pr-1263-abcdef1234567890"),
  ).toEqual({
    stage: "pr-1263",
    prNumber: 1263,
  });

  expect(extractPreviewBucketStage("junkyard-index-rewrite-dashboardassets-pr-961-xyz123")).toEqual(
    {
      stage: "pr-961",
      prNumber: 961,
    },
  );

  const protectedNames = [
    "main",
    "measure-save",
    "production",
    "junkyard-index-rewrite-api-production-ogf6mfjcwijwgivh",
    "junkyard-index-rewrite-marketing-production-abcdef1234567890",
    "junkyard-index-rewrite-donorphotos-production-abcdef1234567890",
    "junkyard-index-rewrite-donorphotos-parallel-abcdef1234567890",
    "junkyard-index-rewrite-api-main-abcdef1234567890",
    "junkyard-index-rewrite-api-measure-save-abcdef1234567890",
    "junkyard-index-ingestion-http-runner",
    "other-app-api-pr-1263-abcdef1234567890",
    "junkyard-index-rewrite-api-pr-0-abcdef",
    "junkyard-index-rewrite-api-pr-0123-abcdef",
    "junkyard-index-rewrite-api-pr-1263-extra-segment",
  ];

  for (const name of protectedNames) {
    expect(extractPreviewWorkerStage(name)).toBeNull();
    expect(extractPreviewBucketStage(name)).toBeNull();
  }

  for (const retiredBucket of [
    "junkyard-index-rewrite-crawlreceipts-pr-1263-abcdef",
    "junkyard-index-rewrite-crawlreports-pr-1263-abcdef",
    "junkyard-index-rewrite-production-pr-1263-abcdef",
  ]) {
    expect(extractPreviewBucketStage(retiredBucket)).toBeNull();
  }
});

test("collectPreviewResources ignores protected resources and groups preview stages deterministically", () => {
  const grouped = collectPreviewResources({
    branches: ["main", "measure-save", "production", "pr-1312", "pr-1096", "pr-1263-backup"],
    workers: [
      "junkyard-index-rewrite-api-production-ogf6mfjcwijwgivh",
      "junkyard-index-rewrite-api-pr-1263-abcd1234",
      "junkyard-index-ingestion-http-runner",
    ],
    buckets: [
      "junkyard-index-rewrite-donorphotos-production-abcd1234",
      "junkyard-index-rewrite-donorphotos-pr-1096-abcd1234",
      "junkyard-index-rewrite-dashboardassets-pr-1096-efgh5678",
    ],
  });

  expect(grouped).toEqual([
    {
      stage: "pr-1096",
      prNumber: 1096,
      hasBranch: true,
      workers: [],
      buckets: [
        "junkyard-index-rewrite-dashboardassets-pr-1096-efgh5678",
        "junkyard-index-rewrite-donorphotos-pr-1096-abcd1234",
      ],
    },
    {
      stage: "pr-1263",
      prNumber: 1263,
      hasBranch: false,
      workers: ["junkyard-index-rewrite-api-pr-1263-abcd1234"],
      buckets: [],
    },
    {
      stage: "pr-1312",
      prNumber: 1312,
      hasBranch: true,
      workers: [],
      buckets: [],
    },
  ]);
});

test("reapOrphanPreviews aborts with zero deletions when GitHub open-PR API fails", async () => {
  const mutations: string[] = [];

  await expect(
    reapOrphanPreviews({
      repo: "AugusDogus/junkyard-index",
      githubToken: "ghs_test",
      planetScaleToken: "id:secret",
      cloudflareAccountId: "acct-1",
      cloudflareApiToken: "cf-tok",
      dryRun: false,
      log: () => {},
      runDestroyPreview: async (stage) => {
        mutations.push(`destroy:${stage}`);
      },
      fetchImpl: async (url, init) => {
        const method = init?.method ?? "GET";

        if (method !== "GET") mutations.push(`${method}:${url}`);

        if (url.includes("/pulls?state=open")) {
          return new Response("service unavailable", { status: 503 });
        }

        return new Response("unexpected", { status: 500 });
      },
    }),
  ).rejects.toThrow("Failed to list open pull requests");

  expect(mutations).toEqual([]);
});

test("reapOrphanPreviews refuses to delete a stage if individual GitHub PR lookup fails or PR is open", async () => {
  const destroyedStages: string[] = [];
  const deleteCalls: string[] = [];

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    log: () => {},
    runDestroyPreview: async (stage) => {
      destroyedStages.push(stage);
    },
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";

      if (method === "DELETE") {
        deleteCalls.push(url);

        return new Response(null, { status: 204 });
      }

      if (url.includes("/pulls?state=open")) {
        return Response.json([{ number: 2001, state: "open" }]);
      }

      if (url.endsWith("/branches?per_page=100&page=1")) {
        return Response.json({
          data: [
            { name: "main" },
            { name: "measure-save" },
            { name: "production" },
            { name: "pr-2001" },
            { name: "pr-2002" },
            { name: "pr-2003" },
            { name: "pr-2004" },
          ],
          next_page_url: null,
        });
      }

      if (url.endsWith("/workers/scripts")) {
        return Response.json({ success: true, result: [] });
      }

      if (url.includes("/r2/buckets")) {
        return Response.json({ success: true, result: { buckets: [] } });
      }

      // PR 2002 lookup fails (500) -> MUST NOT delete!
      if (url.endsWith("/pulls/2002")) {
        return new Response("internal error", { status: 500 });
      }

      // PR 2003 raced and is open on re-check -> MUST NOT delete!
      if (url.endsWith("/pulls/2003")) {
        return Response.json({ number: 2003, state: "open" });
      }

      // PR 2004 is confirmed closed -> DELETE via destroy-preview!
      if (url.endsWith("/pulls/2004")) {
        return Response.json({ number: 2004, state: "closed" });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  expect(result.confirmedOrphans.map((item) => item.stage)).toEqual(["pr-2004"]);
  expect(result.cleanedStages).toEqual(["pr-2004"]);
  expect(result.skippedStages).toEqual([
    { stage: "pr-2001", reason: "PR is open" },
    { stage: "pr-2003", reason: "PR is open on re-check" },
  ]);
  expect(result.failures).toHaveLength(1);
  expect(result.failures[0]?.stage).toBe("pr-2002");
  expect(destroyedStages).toEqual(["pr-2004"]);
  expect(deleteCalls).toEqual([]);
});

test("reapOrphanPreviews re-checks PR state immediately before each destroy so a PR reopened during an earlier destroy is skipped", async () => {
  let pr2005State: "open" | "closed" = "closed";
  const events: string[] = [];

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    log: () => {},
    runDestroyPreview: async (stage) => {
      events.push(`destroy:${stage}`);

      // Simulate PR #2005 being reopened while PR #2004 is being destroyed.
      if (stage === "pr-2004") pr2005State = "open";
    },
    fetchImpl: async (url) => {
      if (url.includes("/pulls?state=open")) return Response.json([]);

      if (url.endsWith("/branches?per_page=100&page=1")) {
        return Response.json({
          data: [{ name: "pr-2004" }, { name: "pr-2005" }],
          next_page_url: null,
        });
      }

      if (url.endsWith("/workers/scripts")) return Response.json({ success: true, result: [] });

      if (url.includes("/r2/buckets")) {
        return Response.json({ success: true, result: { buckets: [] } });
      }

      if (url.endsWith("/pulls/2004")) {
        events.push("check:pr-2004");

        return Response.json({ number: 2004, state: "closed" });
      }

      if (url.endsWith("/pulls/2005")) {
        events.push(`check:pr-2005:${pr2005State}`);

        return Response.json({ number: 2005, state: pr2005State });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  // PR #2005 is checked ONLY after PR #2004 destroy completes, observes "open", and is skipped.
  expect(events).toEqual(["check:pr-2004", "destroy:pr-2004", "check:pr-2005:open"]);
  expect(result.confirmedOrphans.map((item) => item.stage)).toEqual(["pr-2004"]);
  expect(result.cleanedStages).toEqual(["pr-2004"]);
  expect(result.skippedStages).toEqual([{ stage: "pr-2005", reason: "PR is open on re-check" }]);
  expect(result.failures).toEqual([]);
});

test("reapOrphanPreviews --dry-run reports confirmed orphans without any mutations", async () => {
  const mutations: string[] = [];

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: true,
    log: () => {},
    runDestroyPreview: async (stage) => {
      mutations.push(`destroy:${stage}`);
    },
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";

      if (method !== "GET") mutations.push(`${method}:${url}`);

      if (url.includes("/pulls?state=open")) return Response.json([]);

      if (url.endsWith("/branches?per_page=100&page=1")) {
        return Response.json({
          data: [{ name: "main" }, { name: "pr-1263" }],
          next_page_url: null,
        });
      }

      if (url.endsWith("/workers/scripts")) {
        return Response.json({
          success: true,
          result: [{ id: "junkyard-index-rewrite-api-pr-1263-abc123" }],
        });
      }

      if (url.includes("/r2/buckets")) {
        return Response.json({
          success: true,
          result: { buckets: [{ name: "junkyard-index-rewrite-donorphotos-pr-1263-abc123" }] },
        });
      }

      if (url.endsWith("/pulls/1263")) {
        return Response.json({ number: 1263, state: "closed" });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  expect(result.dryRun).toBe(true);
  expect(result.confirmedOrphans.map((item) => item.stage)).toEqual(["pr-1263"]);
  expect(result.cleanedStages).toEqual([]);
  expect(result.failures).toEqual([]);
  expect(mutations).toEqual([]);
});

test("reapOrphanPreviews runs direct R2 bucket and PlanetScale fallback when destroy-preview fails", async () => {
  const deleteCalls: string[] = [];

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    log: () => {},
    runDestroyPreview: async () => {
      throw new Error("missing alchemy state");
    },
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";

      if (method === "DELETE") {
        deleteCalls.push(url);

        return new Response(null, { status: 204 });
      }

      if (url.includes("/pulls?state=open")) return Response.json([]);

      if (url.endsWith("/branches?per_page=100&page=1")) {
        return Response.json({
          data: [{ name: "main" }, { name: "measure-save" }, { name: "pr-1263" }],
          next_page_url: null,
        });
      }

      if (url.endsWith("/workers/scripts")) {
        return Response.json({
          success: true,
          result: [
            { id: "junkyard-index-rewrite-api-production-prod123" },
            { id: "junkyard-index-rewrite-api-pr-1263-abc123" },
          ],
        });
      }

      if (url.includes("/r2/buckets") && url.includes("/objects")) {
        return Response.json({
          result: [{ key: "v1/assets/app.js" }],
          result_info: { cursor: null },
        });
      }

      if (url.includes("/r2/buckets")) {
        return Response.json({
          success: true,
          result: {
            buckets: [
              { name: "junkyard-index-rewrite-donorphotos-production-prod123" },
              { name: "junkyard-index-rewrite-dashboardassets-pr-1263-abc123" },
            ],
          },
        });
      }

      if (url.endsWith("/pulls/1263")) {
        return Response.json({ number: 1263, state: "closed" });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  // Fallback emptied & deleted the R2 bucket and deleted the PlanetScale branch (no direct worker DELETE).
  expect(
    deleteCalls.some((url) =>
      url.endsWith("/r2/buckets/junkyard-index-rewrite-dashboardassets-pr-1263-abc123/objects"),
    ),
  ).toBe(true);
  expect(
    deleteCalls.some((url) =>
      url.endsWith("/r2/buckets/junkyard-index-rewrite-dashboardassets-pr-1263-abc123"),
    ),
  ).toBe(true);
  expect(deleteCalls.some((url) => url.endsWith("/branches/pr-1263"))).toBe(true);
  expect(deleteCalls.some((url) => url.includes("/workers/scripts/"))).toBe(false);

  // Never touched any protected resource.
  expect(deleteCalls.some((url) => url.includes("production") || url.includes("main"))).toBe(false);

  // destroy-preview error is surfaced in failures so ops is notified.
  expect(result.failures).toEqual([{ stage: "pr-1263", error: "missing alchemy state" }]);
});

test("reapOrphanPreviews skips fallback R2 and PlanetScale deletes if PR reopens while destroy-preview is failing", async () => {
  let prState: "open" | "closed" = "closed";
  const deleteCalls: string[] = [];
  let prChecks = 0;

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    log: () => {},
    runDestroyPreview: async () => {
      // Simulate the PR being reopened while destroy-preview retries and fails.
      prState = "open";
      throw new Error("alchemy destroy timed out");
    },
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";

      if (method === "DELETE") {
        deleteCalls.push(url);

        return new Response(null, { status: 204 });
      }

      if (url.includes("/pulls?state=open")) return Response.json([]);

      if (url.endsWith("/branches?per_page=100&page=1")) {
        return Response.json({ data: [{ name: "pr-1263" }], next_page_url: null });
      }

      if (url.endsWith("/workers/scripts")) return Response.json({ success: true, result: [] });

      if (url.includes("/r2/buckets")) {
        return Response.json({
          success: true,
          result: { buckets: [{ name: "junkyard-index-rewrite-dashboardassets-pr-1263-abc123" }] },
        });
      }

      if (url.endsWith("/pulls/1263")) {
        prChecks += 1;

        return Response.json({ number: 1263, state: prState });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  expect(prChecks).toBe(2);
  expect(deleteCalls).toEqual([]);
  expect(result.cleanedStages).toEqual([]);
  expect(result.failures).toEqual([{ stage: "pr-1263", error: "alchemy destroy timed out" }]);
});

test("reapOrphanPreviews records failure instead of cleaned when a stateless api-pr-<N> Worker survives destroy-preview", async () => {
  let workerListCalls = 0;

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    log: () => {},
    runDestroyPreview: async () => {
      // Simulate Alchemy state missing so destroy-preview exits 0 without deleting the Worker.
    },
    fetchImpl: async (url) => {
      if (url.includes("/pulls?state=open")) return Response.json([]);

      if (url.endsWith("/branches?per_page=100&page=1")) {
        return Response.json({ data: [], next_page_url: null });
      }

      if (url.endsWith("/workers/scripts")) {
        workerListCalls += 1;

        return Response.json({
          success: true,
          result: [{ id: "junkyard-index-rewrite-api-pr-1263-abc123" }],
        });
      }

      if (url.includes("/r2/buckets")) {
        return Response.json({ success: true, result: { buckets: [] } });
      }

      if (url.endsWith("/pulls/1263")) {
        return Response.json({ number: 1263, state: "closed" });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  expect(workerListCalls).toBe(2);
  expect(result.cleanedStages).toEqual([]);
  expect(result.failures).toEqual([
    {
      stage: "pr-1263",
      error:
        "Leftover preview Worker(s) survived destroy-preview: junkyard-index-rewrite-api-pr-1263-abc123",
    },
  ]);
});
