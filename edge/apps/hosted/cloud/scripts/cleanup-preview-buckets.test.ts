import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  cleanupPreviewSiteBuckets,
  emptyAndDeletePreviewBucket,
  isPreviewSiteBucketForStage,
} from "./cleanup-preview-buckets.ts";

const BASE_OPTIONS = {
  accountId: "acct-test-123",
  apiToken: "tok-test-secret",
  apiBase: "https://api.cloudflare.test/client/v4",
} as const;

describe("cleanup-preview-buckets safety guards", () => {
  test("refuses non-pr-<number> stages before issuing any API call", async () => {
    let fetchCalls = 0;

    const fetchImpl = async () => {
      fetchCalls += 1;

      return new Response("unexpected", { status: 500 });
    };

    for (const invalidStage of [
      "production",
      "parallel",
      "staging",
      "",
      "pr-",
      "pr-abc",
      "PR-1335",
      "pr-1335-extra",
    ]) {
      await expect(
        cleanupPreviewSiteBuckets(invalidStage, { ...BASE_OPTIONS, fetchImpl }),
      ).rejects.toThrow("non-preview stage");

      await expect(
        emptyAndDeletePreviewBucket(
          "junkyard-index-rewrite-dashboardassets-pr-1335-a1b2c3d4e5f6g7h8",
          invalidStage,
          { ...BASE_OPTIONS, fetchImpl },
        ),
      ).rejects.toThrow("non-preview stage");
    }

    expect(fetchCalls).toBe(0);
  });

  test("refuses bucket names that do not strictly belong to the exact pr-<number> stage", async () => {
    let fetchCalls = 0;

    const fetchImpl = async () => {
      fetchCalls += 1;

      return new Response("unexpected", { status: 500 });
    };

    expect(
      isPreviewSiteBucketForStage(
        "junkyard-index-rewrite-dashboardassets-pr-1335-a1b2c3d4e5f6g7h8",
        "pr-1335",
      ),
    ).toBe(true);
    expect(
      isPreviewSiteBucketForStage(
        "junkyard-index-rewrite-donorphotos-pr-1335-z9y8x7w6v5u4t3s2",
        "pr-1335",
      ),
    ).toBe(true);

    const rejectedBuckets = [
      "junkyard-index-rewrite-dashboardassets-production-a1b2c3d4e5f6g7h8",
      "junkyard-index-rewrite-donorphotos-production-a1b2c3d4e5f6g7h8",
      "junkyard-index-rewrite-dashboardassets-a1b2c3d4e5f6g7h8i9j0k1l2",
      "junkyard-index-rewrite-dashboardassets-pr-133-a1b2c3d4e5f6g7h8",
      "junkyard-index-rewrite-donorphotos-pr-13350-a1b2c3d4e5f6g7h8",
      "junkyard-index-rewrite-crawlreceipts-pr-1335-a1b2c3d4e5f6g7h8",
      "junkyard-index-rewrite-crawlreports-pr-1335-a1b2c3d4e5f6g7h8",
      "junkyard-index-rewrite-production-pr-1335-a1b2c3d4e5f6g7h8",
      "junkyard-index-ingestion-handoff-pr-1335",
      "other-stack-dashboardassets-pr-1335-a1b2c3d4e5f6g7h8",
      "junkyard-index-rewrite-dashboardassets-pr-1335",
    ];

    for (const bucketName of rejectedBuckets) {
      expect(isPreviewSiteBucketForStage(bucketName, "pr-1335")).toBe(false);
      await expect(
        emptyAndDeletePreviewBucket(bucketName, "pr-1335", { ...BASE_OPTIONS, fetchImpl }),
      ).rejects.toThrow("does not belong to preview stage");
    }

    expect(fetchCalls).toBe(0);
  });

  test("paginates buckets and objects, ignores non-matching buckets, empties and deletes both preview buckets", async () => {
    const assetsBucket = "junkyard-index-rewrite-dashboardassets-pr-1335-a1b2c3d4e5f6g7h8";
    const photosBucket = "junkyard-index-rewrite-donorphotos-pr-1335-z9y8x7w6v5u4t3s2";
    const prodBucket = "junkyard-index-rewrite-dashboardassets-production-0000000000000000";
    const otherPrBucket = "junkyard-index-rewrite-donorphotos-pr-999-1111111111111111";

    const deletedBatches: Array<{ readonly bucket: string; readonly keys: ReadonlyArray<string> }> =
      [];

    const deletedBuckets: string[] = [];
    const logs: string[] = [];

    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/client/v4/accounts/acct-test-123/r2/buckets") {
        expect(url.searchParams.get("name_contains")).toBe("-pr-1335-");
        const startAfter = url.searchParams.get("start_after");

        if (startAfter === null) {
          return Response.json({
            result: {
              buckets: [{ name: prodBucket }, { name: assetsBucket }],
            },
          });
        }

        if (startAfter === assetsBucket) {
          return Response.json({
            result: {
              buckets: [{ name: otherPrBucket }, { name: photosBucket }],
            },
          });
        }

        expect(startAfter).toBe(photosBucket);

        return Response.json({
          result: { buckets: [] },
        });
      }

      if (
        method === "GET" &&
        url.pathname === `/client/v4/accounts/acct-test-123/r2/buckets/${assetsBucket}/objects`
      ) {
        const cursor = url.searchParams.get("cursor");

        if (cursor === null) {
          return Response.json({
            result: [{ key: "v1/assets/app.js" }, { key: "page-cache/v1/yards/a.json.gz" }],
            result_info: { cursor: "page-2-token", is_truncated: "true" },
          });
        }

        expect(cursor).toBe("page-2-token");

        return Response.json({
          result: [{ key: "site-catalog/pr-1335/v1.json" }],
          result_info: { cursor: null, is_truncated: null },
        });
      }

      if (
        method === "GET" &&
        url.pathname === `/client/v4/accounts/acct-test-123/r2/buckets/${photosBucket}/objects`
      ) {
        return Response.json({
          result: [],
          result_info: { cursor: null },
        });
      }

      if (method === "DELETE" && url.pathname.endsWith("/objects")) {
        const segments = url.pathname.split("/");
        const bucket = segments[segments.length - 2] ?? "";

        const keys = Schema.decodeUnknownSync(Schema.Array(Schema.String))(
          JSON.parse(String(init?.body ?? "[]")),
        );

        deletedBatches.push({ bucket, keys });

        return Response.json({ result: {} });
      }

      if (method === "DELETE" && url.pathname.includes("/r2/buckets/")) {
        const bucket = url.pathname.split("/").pop() ?? "";
        deletedBuckets.push(bucket);

        return Response.json({ result: {} });
      }

      return new Response(`unhandled ${method} ${input}`, { status: 500 });
    };

    const results = await cleanupPreviewSiteBuckets("pr-1335", {
      ...BASE_OPTIONS,
      bucketsPerPage: 2,
      objectsPerPage: 2,
      fetchImpl,
      log: (msg) => logs.push(msg),
    });

    expect(results).toEqual([
      { bucketName: assetsBucket, deletedObjects: 3, status: "deleted" },
      { bucketName: photosBucket, deletedObjects: 0, status: "deleted" },
    ]);
    expect(deletedBatches).toEqual([
      { bucket: assetsBucket, keys: ["v1/assets/app.js", "page-cache/v1/yards/a.json.gz"] },
      { bucket: assetsBucket, keys: ["site-catalog/pr-1335/v1.json"] },
    ]);
    expect(deletedBuckets).toEqual([assetsBucket, photosBucket]);
    expect(logs).toHaveLength(2);
  });

  test("treats 404 on already-deleted buckets as idempotent and throws after retries on persistent errors", async () => {
    const bucket = "junkyard-index-rewrite-dashboardassets-pr-1335-a1b2c3d4e5f6g7h8";
    const sleepCalls: number[] = [];

    const alreadyGone = await emptyAndDeletePreviewBucket(bucket, "pr-1335", {
      ...BASE_OPTIONS,
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
    });

    expect(alreadyGone).toEqual({
      bucketName: bucket,
      deletedObjects: 0,
      status: "already_deleted",
    });

    await expect(
      emptyAndDeletePreviewBucket(bucket, "pr-1335", {
        ...BASE_OPTIONS,
        maxDeleteAttempts: 3,
        retryDelayMs: 50,
        sleepImpl: async (ms) => {
          sleepCalls.push(ms);
        },
        fetchImpl: async (_input, init) => {
          if ((init?.method ?? "GET") === "GET") {
            return Response.json({ result: [], result_info: { cursor: null } });
          }

          return new Response("BucketNotEmpty", { status: 409 });
        },
      }),
    ).rejects.toThrow("HTTP 409 BucketNotEmpty");

    expect(sleepCalls).toEqual([50, 100]);
  });

  test("retries transient 5xx and 409 responses and still cleans up remaining buckets if one bucket fails", async () => {
    const assetsBucket = "junkyard-index-rewrite-dashboardassets-pr-1335-a1b2c3d4e5f6g7h8";
    const photosBucket = "junkyard-index-rewrite-donorphotos-pr-1335-z9y8x7w6v5u4t3s2";
    const sleepCalls: number[] = [];
    let transientDeleteAttempts = 0;

    const recovered = await emptyAndDeletePreviewBucket(assetsBucket, "pr-1335", {
      ...BASE_OPTIONS,
      maxDeleteAttempts: 3,
      retryDelayMs: 25,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchImpl: async (input, init) => {
        const url = new URL(input);
        const method = init?.method ?? "GET";

        if (method === "GET" && url.pathname.endsWith("/objects")) {
          if (transientDeleteAttempts === 1) {
            return Response.json({
              result: [{ key: "late-write.json" }],
              result_info: { cursor: null },
            });
          }

          return Response.json({ result: [], result_info: { cursor: null } });
        }

        if (method === "DELETE" && url.pathname.endsWith("/objects")) {
          return Response.json({ result: {} });
        }

        transientDeleteAttempts += 1;

        if (transientDeleteAttempts === 1) {
          return new Response("BucketNotEmpty", { status: 409 });
        }

        if (transientDeleteAttempts === 2) {
          return new Response("Internal Error", { status: 503 });
        }

        return Response.json({ result: {} });
      },
    });

    expect(recovered).toEqual({
      bucketName: assetsBucket,
      deletedObjects: 1,
      status: "deleted",
    });
    expect(transientDeleteAttempts).toBe(3);
    expect(sleepCalls).toEqual([25, 50]);

    const deletedBuckets: string[] = [];
    const logs: string[] = [];

    await expect(
      cleanupPreviewSiteBuckets("pr-1335", {
        ...BASE_OPTIONS,
        maxDeleteAttempts: 2,
        retryDelayMs: 10,
        sleepImpl: async () => {},
        log: (msg) => logs.push(msg),
        fetchImpl: async (input, init) => {
          const url = new URL(input);
          const method = init?.method ?? "GET";

          if (method === "GET" && url.pathname === "/client/v4/accounts/acct-test-123/r2/buckets") {
            return Response.json({
              result: {
                buckets: [{ name: assetsBucket }, { name: photosBucket }],
              },
            });
          }

          if (method === "GET" && url.pathname.endsWith("/objects")) {
            return Response.json({ result: [], result_info: { cursor: null } });
          }

          if (method === "DELETE" && url.pathname.endsWith(`/${assetsBucket}`)) {
            return new Response("Service Unavailable", { status: 503 });
          }

          if (method === "DELETE" && url.pathname.endsWith(`/${photosBucket}`)) {
            deletedBuckets.push(photosBucket);

            return Response.json({ result: {} });
          }

          return new Response(`unhandled ${method} ${input}`, { status: 500 });
        },
      }),
    ).rejects.toThrow(`failed for 1/2 bucket(s): ${assetsBucket}`);

    expect(deletedBuckets).toEqual([photosBucket]);
    expect(logs.some((line) => line.includes(`deleted ${photosBucket}`))).toBe(true);
  });
});
