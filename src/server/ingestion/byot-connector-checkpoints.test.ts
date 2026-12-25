import { describe, expect, test } from "bun:test";
import { Effect, Logger, TestClock, TestContext } from "effect";
import { BYOT_CHUNK_CONCURRENCY, streamByotInventory } from "./byot-connector";
import {
  BYOT_CHUNK_REQUESTS,
  BYOT_MAX_RUN_MS,
  BYOT_RETIRED_QUERY_MAX_AGE_MS,
  ByotCursor,
  byotHash,
  byotQueryKey,
  type ByotCache,
} from "./byot-cursor";
import { BYOT_ARRIVALS_URL, BYOT_QUERIES } from "./byot-directory";
import { BYOT_YARDS } from "./byot-configuration";
import { DURABLE_SOURCE_DEFINITIONS } from "./durable-source";
import {
  byotFixtureFeeds,
  byotLegacySliceQueries,
  byotMissingF150,
  byotTerminal,
  byotValue,
} from "./byot-test-fixtures";
import { byotSnapshot } from "./byot-snapshot";
import { ByotResult } from "./byot-result";
import type { CanonicalVehicle } from "./types";
const now = Date.UTC(2026, 10, 15);

describe("BYOT bounded durable daily sweep", () => {
  test("the next daily sweep starts where the published one ended, including a weekly-slice cursor", () => {
    const legacy = byotTerminal(0, now, undefined, byotLegacySliceQueries);
    expect(byotValue(ByotCursor.begin(legacy, now + 86400000))).toMatchObject({
      phase: "arrivals",
      sweepStart: byotLegacySliceQueries,
    });
    const begin = byotValue(ByotCursor.begin(byotTerminal(0), now + 86400000));
    expect(begin).toMatchObject({ phase: "arrivals", sweepStart: 0 });
    if (begin.phase !== "arrivals") throw new Error("Missing daily cursor");
    expect(begin.cache[0]).toHaveLength(BYOT_QUERIES.length);
  });
  test("active queries survive long outages, failed evidence never seeds progress, tampering and forged completion fail", () => {
    const previous = byotTerminal(0);
    const begin = byotValue(ByotCursor.begin(previous, now + 30 * 86400000));
    if (begin.phase !== "arrivals" || previous.phase !== "complete")
      throw new Error("Missing sweep fixture");
    expect(begin.cache).toEqual(previous.cache);
    expect(ByotCursor.begin(begin, now).ok).toBe(false);
    expect(ByotCursor.parse({ ...previous, nextOffset: 1 }).ok).toBe(false);
    const forged = {
      ...previous,
      phase: "complete",
      cache: [[], [], [], [], []],
    };
    expect(
      ByotCursor.parse({
        ...forged,
        checksum: byotHash({ ...forged, checksum: undefined }),
      }).ok,
    ).toBe(false);
    expect(ByotCursor.fromWire("x".repeat(16 * 1024 * 1024 + 1)).ok).toBe(
      false,
    );
  });
  test("a failed request publishes nothing and leaves the caller's input checkpoint intact", async () => {
    const initial = ByotCursor.initial();
    let calls = 0,
      emitted = false;
    const result = await Effect.runPromise(
      Effect.either(
        streamByotInventory({
          startCursor: initial,
          now,
          readPage: () => {
            calls++;
            return Effect.fail(
              ByotResult.error("fixture", "HTTP429 Retry-After: 60"),
            );
          },
          onBatch: () =>
            Effect.sync(() => {
              emitted = true;
            }),
        }),
      ),
    );
    expect(result._tag).toBe("Left");
    expect(calls).toBe(BYOT_CHUNK_CONCURRENCY);
    expect(emitted).toBe(false);
    expect(initial).toEqual(ByotCursor.initial());
  });
  test("a resumed ready checkpoint publishes today's unphotographed donor without requests", async () => {
    const begin = byotValue(ByotCursor.begin(byotTerminal(0), now + 86400000));
    if (begin.phase !== "arrivals") throw new Error("Missing daily cursor");
    const current = byotTerminal(
      begin.sweepStart,
      begin.startedAt,
      begin.cache,
    );
    if (current.phase !== "complete") throw new Error("Missing current cursor");
    const first = current.cache[0]?.[0];
    if (!first) throw new Error("Missing bucket");
    first.records = [byotMissingF150];
    const ready = byotValue(
      ByotCursor.checkpoint({
        ...begin,
        phase: "ready",
        cache: current.cache,
        feeds: BYOT_YARDS.map((yard) => byotFixtureFeeds[yard.code] ?? []),
      }),
    );
    const vehicles: CanonicalVehicle[] = [];
    const result = await Effect.runPromise(
      streamByotInventory({
        startCursor: ready,
        now: now + 86400000,
        readPage: () =>
          Effect.fail(ByotResult.error("test", "Unexpected request")),
        onBatch: (batch) =>
          Effect.sync(() => vehicles.push(...batch)).pipe(Effect.asVoid),
      }),
    );
    expect(result.status).toBe("complete");
    expect(result.pagesProcessed).toBe(0);
    expect(
      vehicles.some((vehicle) => vehicle.stockNumber === "STK044158"),
    ).toBe(true);
  });
});

test("BYOT stops an overdue resumed daily run before dispatch or emission", async () => {
  const start = byotValue(ByotCursor.begin(null, now));
  let calls = 0;
  const result = await Effect.runPromise(
    Effect.either(
      streamByotInventory({
        startCursor: start,
        now: now + BYOT_MAX_RUN_MS + 1,
        readPage: () => {
          calls++;
          return Effect.succeed("[]");
        },
        onBatch: () =>
          Effect.fail(ByotResult.error("test", "Unexpected emission")),
      }),
    ),
  );
  expect(result._tag).toBe("Left");
  expect(calls).toBe(0);
});

test("BYOT resumes yesterday's checkpoint across 00:00Z within its 18h bound and rejects stale >18h/24h runs", async () => {
  const yesterdayMs = Date.parse("2026-12-24T22:00:00Z");
  const todayWithin18hMs = Date.parse("2026-12-25T04:05:00Z");
  const after24hMs = yesterdayMs + 24 * 60 * 60 * 1000 + 1;

  const begin = byotValue(ByotCursor.begin(byotTerminal(0), yesterdayMs));
  if (begin.phase !== "arrivals") throw new Error("Missing daily cursor");
  const current = byotTerminal(begin.sweepStart, begin.startedAt, begin.cache);
  if (current.phase !== "complete") throw new Error("Missing current cursor");
  const ready = byotValue(
    ByotCursor.checkpoint({
      ...begin,
      phase: "ready",
      cache: current.cache,
      feeds: BYOT_YARDS.map((yard) => byotFixtureFeeds[yard.code] ?? []),
    }),
  );

  // Overdue (>24h, also >18h BYOT_MAX_RUN_MS) fails closed without emitting.
  let emittedOnExpired = false;
  const expired = await Effect.runPromise(
    Effect.either(
      streamByotInventory({
        startCursor: ready,
        now: after24hMs,
        readPage: () =>
          Effect.fail(ByotResult.error("test", "Unexpected request")),
        onBatch: () =>
          Effect.sync(() => {
            emittedOnExpired = true;
          }),
      }),
    ),
  );
  expect(expired._tag).toBe("Left");
  expect(emittedOnExpired).toBe(false);

  // Clock 6 minutes behind startedAt (>5m skew) fails closed without emitting.
  let emittedOnFutureSkew = false;
  const futureSkew = await Effect.runPromise(
    Effect.either(
      streamByotInventory({
        startCursor: ready,
        now: yesterdayMs - 6 * 60_000,
        readPage: () =>
          Effect.fail(ByotResult.error("test", "Unexpected request")),
        onBatch: () =>
          Effect.sync(() => {
            emittedOnFutureSkew = true;
          }),
      }),
    ),
  );
  expect(futureSkew._tag).toBe("Left");
  expect(emittedOnFutureSkew).toBe(false);

  // Clock 1 minute behind startedAt (within 5m tolerance) is accepted as fresh.
  const skewVehicles: CanonicalVehicle[] = [];
  const withinSkew = await Effect.runPromise(
    Effect.either(
      streamByotInventory({
        startCursor: ready,
        now: yesterdayMs - 60_000,
        readPage: () =>
          Effect.fail(ByotResult.error("test", "Unexpected request")),
        onBatch: (batch) =>
          Effect.sync(() => skewVehicles.push(...batch)).pipe(Effect.asVoid),
      }),
    ),
  );
  expect(withinSkew._tag).toBe("Right");
  expect(skewVehicles.length).toBeGreaterThan(0);

  // Across 00:00Z within 18h (<=24h) resumes without wiping progress and completes.
  const vehicles: CanonicalVehicle[] = [];
  const resumed = await Effect.runPromise(
    streamByotInventory({
      startCursor: ready,
      now: todayWithin18hMs,
      readPage: () =>
        Effect.fail(ByotResult.error("test", "Unexpected request")),
      onBatch: (batch) =>
        Effect.sync(() => vehicles.push(...batch)).pipe(Effect.asVoid),
    }),
  );
  expect(resumed.status).toBe("complete");
  expect(vehicles.length).toBeGreaterThan(0);
});

test("missed days keep unphotographed stock until the next daily sweep re-checks it", () => {
  let previous = byotTerminal(0);
  if (previous.phase !== "complete") throw new Error("Missing terminal cursor");
  const seeded = previous.cache[0]?.find(
    (entry) => entry.query === byotQueryKey(100),
  );
  if (!seeded) throw new Error("Missing bucket");
  seeded.records = [byotMissingF150];
  previous = byotValue(ByotCursor.checkpoint(previous));
  const feeds = BYOT_YARDS.map((yard) => byotFixtureFeeds[yard.code] ?? []);
  const listed = (cache: ByotCache) =>
    byotSnapshot(feeds, cache).vehicles.some(
      (row) => row.stockNumber === byotMissingF150.StockId,
    );
  const begin = byotValue(ByotCursor.begin(previous, now + 4 * 86400000));
  if (begin.phase !== "arrivals") throw new Error("Missing daily cursor");
  expect(listed(begin.cache)).toBe(true);
  const swept = byotTerminal(begin.sweepStart, begin.startedAt, begin.cache);
  if (swept.phase !== "complete") throw new Error("Missing terminal cursor");
  expect(listed(swept.cache)).toBe(false);
});

test("only retired queries expire after 21 days, while directory changes preserve matching buckets", () => {
  const prior = byotTerminal(0);
  if (prior.phase !== "complete") throw new Error("Missing terminal cursor");
  const retired = byotHash({ make: "REMOVED", model: "QUERY" });
  const directory = [...prior.directory, retired];
  const previous = byotValue(
    ByotCursor.checkpoint({
      ...prior,
      directory,
      scope: byotHash({ yards: BYOT_YARDS, queries: directory }),
      cache: prior.cache.map((yard) => [
        ...yard,
        { query: retired, checkedAt: now, records: [byotMissingF150] },
      ]),
    }),
  );
  const retained = byotValue(
    ByotCursor.begin(previous, now + BYOT_RETIRED_QUERY_MAX_AGE_MS),
  );
  const expired = byotValue(
    ByotCursor.begin(previous, now + BYOT_RETIRED_QUERY_MAX_AGE_MS + 1),
  );
  if (retained.phase !== "arrivals" || expired.phase !== "arrivals")
    throw new Error("Missing daily cursor");
  expect(retained.sweepStart).toBe(0);
  expect(retained.cache[0]?.some((entry) => entry.query === retired)).toBe(
    true,
  );
  expect(expired.cache[0]?.some((entry) => entry.query === retired)).toBe(
    false,
  );
  expect(expired.cache).toEqual(prior.cache);
  expect(
    ByotCursor.parse({
      ...retained,
      scope: previous.scope,
      directory: previous.directory,
      checksum: byotHash({
        ...retained,
        scope: previous.scope,
        directory: previous.directory,
        checksum: undefined,
      }),
    }).ok,
  ).toBe(false);
});

const day = 86_400_000;
const start = Date.UTC(2026, 10, 15);
const empty = JSON.stringify({
  search_id: null,
  data: { availableVehicles: [], compatibleVehicles: [] },
});

test("a chunk stops starting requests while one more could overrun its deadline", async () => {
  const begin = byotValue(ByotCursor.begin(null, start));
  const result = await Effect.runPromise(
    streamByotInventory({
      startCursor: begin,
      now: start,
      maxPages: BYOT_CHUNK_REQUESTS,
      // Each request takes three seconds, including its pacing gap.
      readPage: (url, code) =>
        TestClock.adjust("3 seconds").pipe(
          Effect.as(
            url === BYOT_ARRIVALS_URL
              ? JSON.stringify(byotFixtureFeeds[code] ?? [])
              : empty,
          ),
        ),
      onBatch: () => Effect.void,
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  // Batches of 5 advance virtual time by 15 s each (3 s per request).
  // The 12th batch starts at 165 s (inside the ~174.85 s request start window)
  // and stops before the 13th batch at 180 s could overrun the 4-minute chunk.
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(60);
  expect(result.cursor.phase).toBe("search");
});

test("BYOT batches requests up to BYOT_CHUNK_CONCURRENCY concurrently", async () => {
  const begin = byotValue(ByotCursor.begin(null, start));
  let inFlight = 0;
  let maxInFlight = 0;
  const result = await Effect.runPromise(
    streamByotInventory({
      startCursor: begin,
      now: start,
      maxPages: 10,
      readPage: (url, code) =>
        Effect.promise(async () => {
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight--;
          return url === BYOT_ARRIVALS_URL
            ? JSON.stringify(byotFixtureFeeds[code] ?? [])
            : empty;
        }),
      onBatch: () => Effect.void,
    }),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(10);
  expect(maxInFlight).toBe(BYOT_CHUNK_CONCURRENCY);
});

test("after a request succeeds, a failed one ends the chunk with the work before it, and the next chunk fails on it", async () => {
  let calls = 0;
  const failing =
    (fail: (call: number) => boolean) => (_url: string, code: string) =>
      Effect.suspend(() =>
        fail(++calls)
          ? Effect.fail(ByotResult.error("fixture", "HTTP429 Retry-After: 60"))
          : Effect.succeed(JSON.stringify(byotFixtureFeeds[code] ?? [])),
      );
  const logs: string[] = [];
  const partial = await Effect.runPromise(
    streamByotInventory({
      startCursor: ByotCursor.initial(),
      now: start,
      maxPages: BYOT_CHUNK_REQUESTS,
      readPage: failing((call) => call === 5),
      onBatch: () => Effect.void,
    }).pipe(
      Effect.provide(
        Logger.replace(
          Logger.defaultLogger,
          Logger.make(({ logLevel, message }) => {
            logs.push(`${logLevel.label} ${String(message)}`);
          }),
        ),
      ),
    ),
  );
  // The failure is logged even though the chunk keeps its earlier work.
  expect(logs).toEqual([
    expect.stringMatching(
      new RegExp(
        `^WARN BYOT ${BYOT_YARDS[4]?.code} arrivals request failed after 4 succeeded in this chunk \\(.*HTTP429 Retry-After: 60.*\\)`,
      ),
    ),
  ]);
  expect(partial.status).toBe("paused");
  expect(partial.pagesProcessed).toBe(4);
  expect(partial.cursor).toMatchObject({ phase: "arrivals" });
  if (partial.cursor.phase !== "arrivals") throw new Error("Missing cursor");
  expect(partial.cursor.feeds).toHaveLength(4);
  const retried = await Effect.runPromise(
    Effect.either(
      streamByotInventory({
        startCursor: partial.cursor,
        now: start,
        readPage: failing(() => true),
        onBatch: () => Effect.void,
      }),
    ),
  );
  expect(retried._tag).toBe("Left");
  expect(calls).toBe(6);
});

test("checkpoints without the required search evidence are rejected", () => {
  const legacy = byotTerminal(0, start, undefined, byotLegacySliceQueries);
  if (legacy.phase !== "complete") throw new Error("Missing terminal cursor");
  const shifted = { ...legacy, nextOffset: legacy.nextOffset + 1 };
  expect(
    ByotCursor.parse({
      ...shifted,
      checksum: byotHash({ ...shifted, checksum: undefined }),
    }).ok,
  ).toBe(false);
  const begin = byotValue(ByotCursor.begin(null, start + day));
  if (begin.phase !== "arrivals") throw new Error("Missing daily cursor");
  const weekly = byotTerminal(
    0,
    begin.startedAt,
    undefined,
    byotLegacySliceQueries,
  );
  if (weekly.phase !== "complete") throw new Error("Missing terminal cursor");
  const ready = ByotCursor.checkpoint({
    ...begin,
    phase: "ready",
    feeds: BYOT_YARDS.map((yard) => byotFixtureFeeds[yard.code] ?? []),
    cache: weekly.cache,
  });
  expect(ready.ok).toBe(false);
  if (!ready.ok) {
    expect(ready.error.message).toContain(
      "lacks this run's contiguous search evidence",
    );
    // The message also fits seeding and sealing, where nothing is resumed.
    expect(ready.error.message).not.toContain("resumed");
    expect(ready.error.message).toContain("Published inventory is unchanged");
  }
});

test("the durable source sends BYOT's full chunk request cap", () => {
  expect(DURABLE_SOURCE_DEFINITIONS.byot.maxPagesPerChunk).toBe(
    BYOT_CHUNK_REQUESTS,
  );
});
