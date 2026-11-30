import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Schema } from "effect";
import { dueHours, makeShadowWindow } from "./hourly-shadow-run.ts";
import {
  readLogSlice,
  readRedisBucket,
  WINDOW_START,
  WINDOW_END,
  HOUR_MS,
  EXPIRES,
} from "./hourly-shadow-inputs.ts";
import { ShadowBucket } from "./shadow-log-window.ts";
import { classifyShadowCheckpoint, ShadowCheckpoint } from "./hourly-shadow-checkpoint.ts";
import { IngestionSource } from "@junkyard-index/inventory/source";

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    NEXT_PUBLIC_ALGOLIA_APP_ID: "EXAMPLE",
    ALGOLIA_WRITE_API_KEY: "test",
    UPSTASH_REDIS_REST_URL: "https://fixture.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "test",
  }),
);

test("after the overlap, collect the latest and earliest incomplete hour before expiry", () => {
  const lag = 12 * 60_000;
  expect(dueHours(WINDOW_START + HOUR_MS + lag - 1, new Set())).toEqual([]);
  expect(dueHours(WINDOW_START + HOUR_MS + lag, new Set())).toEqual([0]);
  expect(dueHours(WINDOW_START + 5 * HOUR_MS + lag, new Set([0, 1]))).toEqual([4, 2]);
  expect(dueHours(WINDOW_END + lag, new Set(Array.from({ length: 47 }, (_, n) => n)))).toEqual([
    47,
  ]);
  expect(dueHours(EXPIRES, new Set())).toEqual([]);
});

test("pagination reads only the approved GET log endpoint and limits each capture to three pages", async () => {
  const raw = {
    timestamp: new Date(WINDOW_START + HOUR_MS / 2).toISOString(),
    sha1: "x",
    method: "GET",
    url: "/1/logs",
    query_body: "",
    answer_code: "200",
    processing_time_ms: "1",
    answer: "",
  };

  const replies = JSON.stringify({ logs: Array.from({ length: 1000 }, () => raw) });
  const calls: string[] = [];

  const value = await Effect.runPromise(
    readLogSlice(0, (url, init) => {
      calls.push(url);
      expect(init.method ?? "GET").toBe("GET");

      return Effect.succeed(replies);
    }).pipe(Effect.provide(config)),
  );

  expect(calls).toEqual(
    [0, 1000, 2000].map(
      (offset) => "https://EXAMPLE.algolia.net/1/logs?type=query&length=1000&offset=" + offset,
    ),
  );
  expect(value.logs).toHaveLength(3000);
  expect(value.pageLimitReached).toBe(true);
  expect(value.lowerBracket).toBeNull();
});

test("one atomic Redis bucket read rejects contradictory counters", async () => {
  const read = (count: number) =>
    readRedisBucket(2, (url, init) => {
      expect(url).toBe("https://fixture.upstash.io");
      expect(init.method).toBe("POST");

      const body = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Tuple([Schema.String, Schema.String, Schema.Int, Schema.String, Schema.String]),
        ),
      )(init.body);

      expect(body[0]).toBe("EVAL");
      expect(body[1]).toContain("LRANGE");
      expect(body[1]).toContain("HGETALL");
      expect(body.slice(2)).toEqual([
        2,
        "junkyard-index:rewrite:buyer-shadow:v1:{" + WINDOW_START + ":2}:records",
        "junkyard-index:rewrite:buyer-shadow:v1:{" + WINDOW_START + ":2}:counts",
      ]);

      return Effect.succeed(JSON.stringify({ result: [[], ["batch", String(count)]] }));
    }).pipe(Effect.provide(config));

  expect((await Effect.runPromise(read(0))).bucket.limits.batch).toBe(0);
  expect(await Effect.runPromise(Effect.result(read(1)))).toHaveProperty("_tag", "Failure");
});

test("the window rejects collector timestamps in the wrong hour", async () => {
  const bucket = Schema.decodeUnknownSync(ShadowBucket)({
    limits: { batch: 1, clock: 0, invalid: 0, oversized: 0, capacity: 0 },
    coverage: {},
    records: [
      {
        provenance: "browser-reported",
        receivedAt: WINDOW_START,
        submission: { version: 1, kind: "unpaired", sentAt: WINDOW_START },
      },
    ],
  });

  expect(
    (await Effect.runPromise(makeShadowWindow(new Map([[0, bucket]])))).hours[0]?.records,
  ).toHaveLength(1);
  expect(
    await Effect.runPromise(Effect.result(makeShadowWindow(new Map([[1, bucket]])))),
  ).toHaveProperty("_tag", "Failure");
});

test("truncated source history prevents attesting authoritative visibility", () => {
  const raw = Schema.decodeUnknownSync(ShadowCheckpoint)({
    capturedAt: WINDOW_START,
    sourceSamples: IngestionSource.literals.map((source, n) => ({
      source,
      examined: n === 0 ? 65 : 1,
      publishedAt: WINDOW_START,
      ownerHidden: 0,
    })),
    latestPublication: null,
    latestSearchReleaseAt: null,
    indexVersion: null,
    liveGeneration: null,
    inFlightGeneration: null,
    projector: null,
    retainedOutboxTip: null,
    visibility: { status: "observed", hiddenSources: [] },
    projection: "missing-checkpoint",
    historicalRequestGeneration: "unknown",
  });

  expect(classifyShadowCheckpoint(raw).visibility.status).toBe("source-lookback-truncated");
});
