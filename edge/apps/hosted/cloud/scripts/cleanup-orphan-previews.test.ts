import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  DEFAULT_STUCK_THRESHOLD_MS,
  collectPreviewResources,
  extractPreviewBranchStage,
  extractPreviewBucketStage,
  extractPreviewWorkerStage,
  hasActiveBillingResources,
  loadFailureState,
  parsePreviewStage,
  reapOrphanPreviews,
  runCleanupOrphanPreviewsCli,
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

test("collectPreviewResources ignores protected resources and prioritizes active billing stages before bucket-only stages", () => {
  const grouped = collectPreviewResources({
    branches: ["main", "measure-save", "production", "pr-1312", "pr-1096", "pr-1263-backup"],
    workers: [
      "junkyard-index-rewrite-api-production-ogf6mfjcwijwgivh",
      "junkyard-index-rewrite-api-pr-1263-abcd1234",
      "junkyard-index-ingestion-http-runner",
    ],
    buckets: [
      "junkyard-index-rewrite-donorphotos-production-abcd1234",
      "junkyard-index-rewrite-donorphotos-pr-1001-aaaa1111",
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
    {
      stage: "pr-1001",
      prNumber: 1001,
      hasBranch: false,
      workers: [],
      buckets: ["junkyard-index-rewrite-donorphotos-pr-1001-aaaa1111"],
    },
  ]);

  expect(grouped.map((item) => hasActiveBillingResources(item))).toEqual([true, true, true, false]);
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
      retryDelayMs: 0,
      sleepImpl: async () => {},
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

test("reapOrphanPreviews retries transient 5xx/429 on GitHub, PlanetScale, and Workers list calls with timeout signals", async () => {
  let ghCalls = 0;
  let psCalls = 0;
  let workerCalls = 0;
  let allHadSignals = true;

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: true,
    retryDelayMs: 0,
    sleepImpl: async () => {},
    log: () => {},
    fetchImpl: async (url, init) => {
      if (init?.signal === undefined) allHadSignals = false;

      if (url.includes("/pulls?state=open")) {
        ghCalls += 1;

        return ghCalls === 1 ? new Response("rate limit", { status: 429 }) : Response.json([]);
      }

      if (url.includes("/branches?")) {
        psCalls += 1;

        return psCalls === 1
          ? new Response("upstream timeout", { status: 504 })
          : Response.json({ data: [{ name: "main" }], next_page_url: null });
      }

      if (url.endsWith("/workers/scripts")) {
        workerCalls += 1;

        return workerCalls === 1
          ? new Response("unavailable", { status: 503 })
          : Response.json({ success: true, result: [] });
      }

      if (url.includes("/r2/buckets")) {
        return Response.json({ success: true, result: { buckets: [] } });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  expect(allHadSignals).toBe(true);
  expect(ghCalls).toBe(2);
  expect(psCalls).toBe(2);
  expect(workerCalls).toBe(2);
  expect(result.discoveredStages).toEqual([]);
  expect(result.failures).toEqual([]);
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
    retryDelayMs: 0,
    sleepImpl: async () => {},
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

      if (url.endsWith("/pulls/2002")) {
        return new Response("internal error", { status: 500 });
      }

      if (url.endsWith("/pulls/2003")) {
        return Response.json({ number: 2003, state: "open" });
      }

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
  expect(result.failureState["pr-2002"]).toBeDefined();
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
    concurrency: 1,
    log: () => {},
    runDestroyPreview: async (stage) => {
      events.push(`destroy:${stage}`);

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

test("reapOrphanPreviews runs direct Worker (?force=true), R2, and PlanetScale fallback when destroy-preview fails", async () => {
  const deleteCalls: string[] = [];

  const liveWorkers = new Set([
    "junkyard-index-rewrite-api-production-prod123",
    "junkyard-index-rewrite-api-pr-1263-abc123",
  ]);

  const fixedNow = 1_700_000_000_000;

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    now: () => fixedNow,
    log: () => {},
    runDestroyPreview: async () => {
      throw new Error("missing alchemy state");
    },
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";

      if (method === "DELETE") {
        deleteCalls.push(url);

        if (url.includes("/workers/scripts/junkyard-index-rewrite-api-pr-1263-abc123?force=true")) {
          liveWorkers.delete("junkyard-index-rewrite-api-pr-1263-abc123");
        }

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
          result: [...liveWorkers].map((id) => ({ id })),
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

  expect(
    deleteCalls.some((url) =>
      url.endsWith("/workers/scripts/junkyard-index-rewrite-api-pr-1263-abc123?force=true"),
    ),
  ).toBe(true);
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

  expect(deleteCalls.some((url) => url.includes("production") || url.includes("main"))).toBe(false);
  expect(result.failures).toEqual([
    { stage: "pr-1263", error: "missing alchemy state", firstFailedAt: fixedNow, stuck: false },
  ]);
});

test("reapOrphanPreviews deletes stateless surviving api-pr-* Worker via ?force=true and skips delete if PR reopened", async () => {
  const deleteCalls: string[] = [];

  const liveWorkers = new Set([
    "junkyard-index-rewrite-api-production-prod123",
    "junkyard-index-rewrite-api-pr-1263-abc123",
    "junkyard-index-rewrite-api-pr-1264-def456",
  ]);

  let pr1264State: "open" | "closed" = "closed";

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    concurrency: 1,
    log: () => {},
    runDestroyPreview: async (stage) => {
      // Simulate Alchemy exiting 0 ("Plan: no resources") while PR #1264 reopens mid-flight.
      if (stage === "pr-1264") pr1264State = "open";
    },
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";

      if (method === "DELETE") {
        deleteCalls.push(url);

        if (url.includes("/workers/scripts/junkyard-index-rewrite-api-pr-1263-abc123?force=true")) {
          liveWorkers.delete("junkyard-index-rewrite-api-pr-1263-abc123");
        }

        return new Response(null, { status: 204 });
      }

      if (url.includes("/pulls?state=open")) return Response.json([]);

      if (url.endsWith("/branches?per_page=100&page=1")) {
        return Response.json({ data: [], next_page_url: null });
      }

      if (url.endsWith("/workers/scripts")) {
        return Response.json({
          success: true,
          result: [...liveWorkers].map((id) => ({ id })),
        });
      }

      if (url.includes("/r2/buckets")) {
        return Response.json({ success: true, result: { buckets: [] } });
      }

      if (url.endsWith("/pulls/1263")) {
        return Response.json({ number: 1263, state: "closed" });
      }

      if (url.endsWith("/pulls/1264")) {
        return Response.json({ number: 1264, state: pr1264State });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  // pr-1263 stateless Worker was deleted via ?force=true and verified gone.
  expect(deleteCalls).toEqual([
    "https://api.cloudflare.com/client/v4/accounts/acct-1/workers/scripts/junkyard-index-rewrite-api-pr-1263-abc123?force=true",
  ]);
  expect(result.cleanedStages).toEqual(["pr-1263"]);
  // pr-1264 reopened before fallback delete -> Worker was NOT deleted!
  expect(result.skippedStages).toEqual([{ stage: "pr-1264", reason: "PR is open on re-check" }]);
  expect(result.failures).toEqual([]);
});

test("reapOrphanPreviews skips fallback R2 and PlanetScale deletes if PR reopens while destroy-preview is failing", async () => {
  let prState: "open" | "closed" = "closed";
  const deleteCalls: string[] = [];
  let prChecks = 0;
  const fixedNow = 1_700_000_000_000;

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    now: () => fixedNow,
    log: () => {},
    runDestroyPreview: async () => {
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
  expect(result.failures).toEqual([
    { stage: "pr-1263", error: "alchemy destroy timed out", firstFailedAt: fixedNow, stuck: false },
  ]);
});

test("reapOrphanPreviews processes active billing stages first and executes with bounded concurrency", async () => {
  const startOrder: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    concurrency: 2,
    log: () => {},
    runDestroyPreview: async (stage) => {
      startOrder.push(`destroy:${stage}`);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
    },
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";

      if (url.includes("/pulls?state=open")) return Response.json([]);

      if (url.endsWith("/branches?per_page=100&page=1")) {
        return Response.json({
          data: [{ name: "pr-2100" }, { name: "pr-2101" }, { name: "pr-2102" }],
          next_page_url: null,
        });
      }

      if (url.endsWith("/workers/scripts")) return Response.json({ success: true, result: [] });

      if (url.includes("/r2/buckets") && url.includes("/objects")) {
        return Response.json({ result: [], result_info: { cursor: null } });
      }

      if (method === "DELETE" && url.includes("/r2/buckets/")) {
        const match = /-(pr-\d+)-/u.exec(url);

        if (match?.[1]) startOrder.push(`bucket:${match[1]}`);

        return Response.json({ result: {} });
      }

      if (url.includes("/r2/buckets")) {
        const urlObj = new URL(url);
        const nameContains = urlObj.searchParams.get("name_contains");

        const allBuckets = [
          { name: "junkyard-index-rewrite-dashboardassets-pr-1001-aaaa1111" },
          { name: "junkyard-index-rewrite-dashboardassets-pr-1002-bbbb2222" },
        ];

        const filtered = nameContains
          ? allBuckets.filter((bucket) => bucket.name.includes(nameContains))
          : allBuckets;

        return Response.json({ success: true, result: { buckets: filtered } });
      }

      const prMatch = /\/pulls\/(\d+)$/u.exec(url);

      if (prMatch?.[1]) {
        return Response.json({ number: Number(prMatch[1]), state: "closed" });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  expect(result.cleanedStages).toEqual(["pr-2100", "pr-2101", "pr-2102", "pr-1001", "pr-1002"]);
  expect(result.failures).toEqual([]);
  expect(maxInFlight).toBe(2);
  const firstBucketIndex = startOrder.findIndex((entry) => entry.startsWith("bucket:"));
  const lastDestroyIndex = startOrder.findLastIndex((entry) => entry.startsWith("destroy:"));
  expect(firstBucketIndex).toBeGreaterThan(lastDestroyIndex);
});

test("reapOrphanPreviews skips Alchemy destroy-preview for bucket-only stages, re-checks PR state, and requeues failed bucket stage for end-of-run pass", async () => {
  const destroyCalls: string[] = [];
  const deletedBuckets: string[] = [];
  let bucket1112ObjectListCalls = 0;

  const bucket1112 = "junkyard-index-rewrite-dashboardassets-pr-1112-abcdef1234567890";
  const bucket1113 = "junkyard-index-rewrite-donorphotos-pr-1113-abcdef1234567890";

  const result = await reapOrphanPreviews({
    repo: "AugusDogus/junkyard-index",
    githubToken: "ghs_test",
    planetScaleToken: "id:secret",
    cloudflareAccountId: "acct-1",
    cloudflareApiToken: "cf-tok",
    dryRun: false,
    maxAttempts: 2,
    retryDelayMs: 0,
    sleepImpl: async () => {},
    log: () => {},
    runDestroyPreview: async (stage) => {
      destroyCalls.push(stage);
    },
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";

      if (url.includes("/pulls?state=open")) return Response.json([]);

      if (url.endsWith("/branches?per_page=100&page=1")) {
        return Response.json({
          data: [{ name: "main" }, { name: "measure-save" }],
          next_page_url: null,
        });
      }

      if (url.endsWith("/workers/scripts")) return Response.json({ success: true, result: [] });

      if (url.endsWith("/pulls/1112")) return Response.json({ number: 1112, state: "closed" });

      if (url.endsWith("/pulls/1113")) return Response.json({ number: 1113, state: "open" });

      if (method === "GET" && url.includes(`/${bucket1112}/objects`)) {
        bucket1112ObjectListCalls += 1;

        // Fail both attempts during the main pass, then succeed on the end-of-run requeue pass!
        if (bucket1112ObjectListCalls <= 2) {
          return new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 10001, message: "internal error" }],
            }),
            { status: 500 },
          );
        }

        return Response.json({ result: [], result_info: { cursor: null } });
      }

      if (method === "DELETE" && url.includes("/r2/buckets/")) {
        deletedBuckets.push(url.split("/").pop() ?? "");

        return Response.json({ result: {} });
      }

      if (url.includes("/r2/buckets")) {
        const parsed = new URL(url);
        const contains = parsed.searchParams.get("name_contains");
        const all = [{ name: bucket1112 }, { name: bucket1113 }];
        const matched = contains ? all.filter((item) => item.name.includes(contains)) : all;

        return Response.json({ success: true, result: { buckets: matched } });
      }

      return new Response("unexpected", { status: 500 });
    },
  });

  expect(destroyCalls).toEqual([]);
  expect(bucket1112ObjectListCalls).toBe(3);
  expect(deletedBuckets).toEqual([bucket1112]);
  expect(result.cleanedStages).toEqual(["pr-1112"]);
  expect(result.skippedStages).toEqual([{ stage: "pr-1113", reason: "PR is open on re-check" }]);
  expect(result.failures).toEqual([]);
  expect(result.needsAttention).toBe(false);
});

test("reapOrphanPreviews stops cleanly at soft time budget and CLI exits 0 with needs_attention=true", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "orphan-reaper-budget-"));
  const outputPath = join(tempDir, "github-output.txt");
  const statePath = join(tempDir, "state.json");
  let currentNowMs = 1_000_000;
  const destroyed: string[] = [];

  try {
    const result = await runCleanupOrphanPreviewsCli(
      ["--state-file", statePath],
      {
        GITHUB_REPOSITORY: "AugusDogus/junkyard-index",
        GH_TOKEN: "ghs_test",
        PLANETSCALE_PREVIEW_TOKEN: "id:secret",
        JUNKYARD_DEPLOY_ENV_JSON: JSON.stringify({
          CLOUDFLARE_ACCOUNT_ID: "acct-1",
          CLOUDFLARE_API_TOKEN: "cf-tok",
        }),
        GITHUB_OUTPUT: outputPath,
      },
      {
        concurrency: 1,
        maxDurationMs: 1000,
        now: () => currentNowMs,
        log: () => {},
        runDestroyPreview: async (stage) => {
          destroyed.push(stage);
          currentNowMs += 1_500;
        },
        fetchImpl: async (url) => {
          if (url.includes("/pulls?state=open")) return Response.json([]);

          if (url.endsWith("/branches?per_page=100&page=1")) {
            return Response.json({
              data: [{ name: "pr-3001" }, { name: "pr-3002" }, { name: "pr-3003" }],
              next_page_url: null,
            });
          }

          if (url.endsWith("/workers/scripts")) return Response.json({ success: true, result: [] });

          if (url.includes("/r2/buckets")) {
            return Response.json({ success: true, result: { buckets: [] } });
          }

          const prMatch = /\/pulls\/(\d+)$/u.exec(url);

          if (prMatch?.[1]) {
            return Response.json({ number: Number(prMatch[1]), state: "closed" });
          }

          return new Response("unexpected", { status: 500 });
        },
      },
    );

    expect(destroyed).toEqual(["pr-3001"]);
    expect(result.cleanedStages).toEqual(["pr-3001"]);
    expect(result.deferredStages).toEqual(["pr-3002", "pr-3003"]);
    expect(result.stoppedForTimeBudget).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.needsAttention).toBe(true);
    expect(result.shouldFailRun).toBe(false);

    const outputText = readFileSync(outputPath, "utf8");
    expect(outputText).toContain("needs_attention=true");
    expect(outputText).toContain("deferred_count=2");
    expect(outputText).toContain("cleaned_count=1");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("3-day failure persistence state file: first failure on old PR exits 0, >=3d failing exits 1, succeeding clears state", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "orphan-reaper-state-"));
  const statePath = join(tempDir, "state.json");
  const outputPath1 = join(tempDir, "out-1.txt");
  const outputPath2 = join(tempDir, "out-2.txt");
  const outputPath3 = join(tempDir, "out-3.txt");

  const day1Ms = Date.parse("2026-12-26T08:15:00Z");
  const day4Ms = day1Ms + DEFAULT_STUCK_THRESHOLD_MS;
  const day5Ms = day4Ms + 24 * 60 * 60 * 1000;
  let shouldFailBucket = true;

  const baseEnv = {
    GITHUB_REPOSITORY: "AugusDogus/junkyard-index",
    GH_TOKEN: "ghs_test",
    PLANETSCALE_PREVIEW_TOKEN: "id:secret",
    JUNKYARD_DEPLOY_ENV_JSON: JSON.stringify({
      CLOUDFLARE_ACCOUNT_ID: "acct-1",
      CLOUDFLARE_API_TOKEN: "cf-tok",
    }),
  };

  const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";

    if (url.includes("/pulls?state=open")) return Response.json([]);

    if (url.endsWith("/branches?per_page=100&page=1")) {
      return Response.json({ data: [], next_page_url: null });
    }

    if (url.endsWith("/workers/scripts")) return Response.json({ success: true, result: [] });

    // PR closed 5 days BEFORE day1: must STILL exit 0 on its first-ever failure!
    if (url.endsWith("/pulls/4001")) {
      return Response.json({
        number: 4001,
        state: "closed",
        closed_at: "2026-12-21T00:00:00Z",
      });
    }

    if (method === "GET" && url.includes("/objects")) {
      return shouldFailBucket
        ? new Response("Forbidden", { status: 403 })
        : Response.json({ result: [], result_info: { cursor: null } });
    }

    if (method === "DELETE" && url.includes("/r2/buckets/")) {
      return Response.json({ result: {} });
    }

    if (url.includes("/r2/buckets")) {
      return Response.json({
        success: true,
        result: {
          buckets: [{ name: "junkyard-index-rewrite-dashboardassets-pr-4001-abcd1234" }],
        },
      });
    }

    return new Response("unexpected", { status: 500 });
  };

  try {
    // (a) Day 1: PR closed 5 days ago hits its first-ever failure -> exits 0, needs_attention=true, NOT stuck!
    const run1 = await runCleanupOrphanPreviewsCli(
      [`--state-file=${statePath}`],
      { ...baseEnv, GITHUB_OUTPUT: outputPath1 },
      {
        now: () => day1Ms,
        retryDelayMs: 0,
        sleepImpl: async () => {},
        log: () => {},
        fetchImpl: mockFetch,
      },
    );

    expect(run1.failures).toHaveLength(1);
    expect(run1.failures[0]?.firstFailedAt).toBe(day1Ms);
    expect(run1.failures[0]?.stuck).toBe(false);
    expect(run1.needsAttention).toBe(true);
    expect(run1.shouldFailRun).toBe(false);
    expect(loadFailureState(statePath, () => {})).toEqual({ "pr-4001": day1Ms });

    const out1 = readFileSync(outputPath1, "utf8");
    expect(out1).toContain("needs_attention=true");
    expect(out1).toContain("failed_stages=pr-4001");
    expect(out1).toContain("stuck_stages=\n");

    // (b) Day 4 (>= 3 days after firstFailedAt): same stage still failing -> exits non-zero (stuck)!
    await expect(
      runCleanupOrphanPreviewsCli(
        ["--state-file", statePath],
        { ...baseEnv, GITHUB_OUTPUT: outputPath2 },
        {
          now: () => day4Ms,
          retryDelayMs: 0,
          sleepImpl: async () => {},
          log: () => {},
          fetchImpl: mockFetch,
        },
      ),
    ).rejects.toThrow("failing >= 3 days");

    const out2 = readFileSync(outputPath2, "utf8");
    expect(out2).toContain("needs_attention=true");
    expect(out2).toContain("stuck_stages=pr-4001");
    // Original firstFailedAt timestamp is preserved across runs.
    expect(loadFailureState(statePath, () => {})).toEqual({ "pr-4001": day1Ms });

    // (c) Day 5: stage succeeds -> removed from state map and exits 0 cleanly!
    shouldFailBucket = false;

    const run3 = await runCleanupOrphanPreviewsCli(
      ["--state-file", statePath],
      { ...baseEnv, GITHUB_OUTPUT: outputPath3 },
      {
        now: () => day5Ms,
        retryDelayMs: 0,
        sleepImpl: async () => {},
        log: () => {},
        fetchImpl: mockFetch,
      },
    );

    expect(run3.cleanedStages).toEqual(["pr-4001"]);
    expect(run3.failures).toEqual([]);
    expect(run3.needsAttention).toBe(false);
    expect(loadFailureState(statePath, () => {})).toEqual({});
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("top-level enumeration crash and unknown CLI flags exit non-zero with zero mutations", async () => {
  const mutations: string[] = [];

  await expect(runCleanupOrphanPreviewsCli(["--bogus"], {}, { log: () => {} })).rejects.toThrow(
    "Unknown argument",
  );

  await expect(
    runCleanupOrphanPreviewsCli(
      [],
      {
        GITHUB_REPOSITORY: "AugusDogus/junkyard-index",
        GH_TOKEN: "ghs_test",
        PLANETSCALE_PREVIEW_TOKEN: "id:secret",
        JUNKYARD_DEPLOY_ENV_JSON: JSON.stringify({
          CLOUDFLARE_ACCOUNT_ID: "acct-1",
          CLOUDFLARE_API_TOKEN: "cf-tok",
        }),
      },
      {
        retryDelayMs: 0,
        sleepImpl: async () => {},
        log: () => {},
        runDestroyPreview: async (stage) => {
          mutations.push(`destroy:${stage}`);
        },
        fetchImpl: async (url, init) => {
          const method = init?.method ?? "GET";

          if (method !== "GET") mutations.push(`${method}:${url}`);

          if (url.includes("/pulls?state=open")) return Response.json([]);

          if (url.endsWith("/branches?per_page=100&page=1")) {
            return new Response("unauthorized", { status: 401 });
          }

          if (url.endsWith("/workers/scripts")) return Response.json({ success: true, result: [] });

          if (url.includes("/r2/buckets")) {
            return Response.json({ success: true, result: { buckets: [] } });
          }

          return new Response("unexpected", { status: 500 });
        },
      },
    ),
  ).rejects.toThrow("Failed to list PlanetScale branches");

  expect(mutations).toEqual([]);
});
