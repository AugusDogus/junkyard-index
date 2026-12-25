import { afterEach, expect, test } from "bun:test";
import { Effect, Either } from "effect";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import { PausedChunkWait } from "./paused-chunk-wait";
import { CENTRAL_MID_CRAWL_403_COOLDOWN } from "./central-client";
import {
  queuedHostPacing,
  runWithQueuedHost,
} from "./provider-host-test-support";
import {
  CentralCursor,
  CENTRAL_MAX_CURSOR_BYTES,
  type CentralCursor as Cursor,
} from "./central-cursor";
import {
  streamCentralInventory,
  streamCentralInventoryWithRequestGate,
  type CentralStreamResult,
} from "./central-connector";
import type { CentralCanonicalVehicle } from "./central-transform";
import {
  isDurableSourceCursorTerminal,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./durable-source";
import {
  centralFixtureDirectory,
  centralFixtureMake,
  centralFixtureModel,
  centralFixtureModelPage,
  centralFixtureRecord,
  centralFixtureRoot,
} from "./central-test-fixtures";
import {
  CENTRAL_MAKES,
  CENTRAL_ORIGIN,
  CENTRAL_ROOT,
} from "./central-yard-metadata";
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
const fixture = () => {
  const models = Array.from({ length: 5 }, (_, index) => ({
    ...centralFixtureModel,
    path: centralFixtureModel.path + index,
    label: "ILX" + index,
    count: 1000,
  }));
  const pages = new Map<string, string>([
    [CENTRAL_ROOT, centralFixtureRoot],
    [CENTRAL_MAKES, centralFixtureDirectory([centralFixtureMake], "makes")],
    [
      CENTRAL_ORIGIN + centralFixtureMake.path,
      centralFixtureDirectory(models, "models"),
    ],
  ]);
  models.forEach((model, index) =>
    pages.set(
      CENTRAL_ORIGIN + model.path,
      centralFixtureModelPage(
        Array.from({ length: 1000 }, (_, offset) =>
          centralFixtureRecord(index * 1000 + offset + 1, model.label),
        ),
        centralFixtureMake,
        model,
      ),
    ),
  );
  const requested: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      requested.push(url);
      const body = pages.get(url);
      if (body === undefined)
        throw new Error("Unexpected fixture request " + url);
      return new Response(body, { headers: { "content-type": "text/html" } });
    },
    { preconnect: original.preconnect },
  );
  return { pages, requested };
};
test("Central serializes every paused prefix and emits the complete source only once", async () => {
  const { requested } = fixture();
  let cursor: Cursor = CentralCursor.initial;
  let vehicles: CentralCanonicalVehicle[] = [];
  let yards = 0;
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamCentralInventoryWithRequestGate(
        {
          startCursor: cursor,
          maxPages: 2,
          onBatch: (batch) =>
            Effect.sync(() => {
              vehicles = batch;
            }),
          onYards: (batch) =>
            Effect.sync(() => {
              yards += batch.length;
            }),
        },
        gate,
      ),
    );
    cursor = CentralCursor.parse(CentralCursor.serialize(result.cursor));
    if (result.status === "paused") {
      expect(result.count).toBe(0);
      expect(result.observedVins).toEqual([]);
      expect(Object.values(result.accounting)).toEqual([0, 0, 0, 0]);
      expect(vehicles).toEqual([]);
    } else {
      expect(result.count).toBe(5000);
      expect(result.accounting.recordsProcessed).toBe(5000);
      expect(result.accounting.recordsRejected).toBe(0);
    }
  }
  expect(vehicles).toHaveLength(5000);
  expect(yards).toBe(1);
  // Opening root, makes, one menu and five models; closing root and makes.
  expect(requested).toHaveLength(10);
  const count = requested.length;
  await Effect.runPromise(
    streamCentralInventoryWithRequestGate(
      {
        startCursor: cursor,
        onBatch: () => Effect.die("terminal replay must not emit"),
      },
      gate,
    ),
  );
  expect(requested).toHaveLength(count);
});
test("Central's real terminal cursor is durable terminal evidence and its mid-crawl cursor is not", async () => {
  fixture();
  let cursor: Cursor = CentralCursor.initial;
  let midWire: string | null = null;
  while (cursor.phase !== "complete") {
    const result: CentralStreamResult = await Effect.runPromise(
      streamCentralInventoryWithRequestGate(
        { startCursor: cursor, maxPages: 2, onBatch: () => Effect.void },
        gate,
      ),
    );
    const wire: string = serializeDurableSourceCursor<"central">(result.cursor);
    midWire ??= wire;
    cursor = parseDurableSourceCursor("central", wire);
  }
  const wire = serializeDurableSourceCursor<"central">(cursor);
  const parsed = parseDurableSourceCursor("central", wire);
  expect(serializeDurableSourceCursor<"central">(parsed)).toBe(wire);
  if (parsed.phase !== "complete") throw new Error("Expected complete cursor");
  expect(parsed.census?.models.length ?? 0).toBeGreaterThan(0);
  expect(isDurableSourceCursorTerminal("central", wire)).toBe(true);
  if (midWire === null) throw new Error("Crawl produced no chunk cursor");
  expect(parseDurableSourceCursor("central", midWire).phase).not.toBe(
    "complete",
  );
  expect(isDurableSourceCursorTerminal("central", midWire)).toBe(false);
});
test("Central closing changes and callback failures never return a completed checkpoint", async () => {
  const { pages, requested } = fixture();
  const opening = await Effect.runPromise(
    streamCentralInventoryWithRequestGate(
      { maxPages: 8, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(opening.status).toBe("paused");
  expect(requested).toHaveLength(8);
  pages.set(CENTRAL_ROOT, centralFixtureRoot.replace("DD15", "FOREIGN"));
  await expect(
    Effect.runPromise(
      streamCentralInventoryWithRequestGate(
        { startCursor: opening.cursor, onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("supplier");
  fixture();
  await expect(
    Effect.runPromise(
      streamCentralInventoryWithRequestGate(
        {
          startCursor: opening.cursor,
          onBatch: () => Effect.fail(new Error("staging failed")),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("staging failed");
  expect(opening.cursor.phase).toBe("closing");
});
test("Central rejects corrupt or oversized checkpoints before transport", async () => {
  const { requested } = fixture();
  expect(() =>
    CentralCursor.parse(" ".repeat(CENTRAL_MAX_CURSOR_BYTES + 1)),
  ).toThrow("4 MiB");
  const corrupt = { ...CentralCursor.initial, checksum: "0".repeat(64) };
  await expect(
    Effect.runPromise(
      streamCentralInventoryWithRequestGate(
        { startCursor: corrupt, onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("integrity");
  expect(requested).toEqual([]);
}, 60_000);
const queuedChunk = (startCursor: Cursor, turnWaitMs: number) =>
  runWithQueuedHost(
    streamCentralInventoryWithRequestGate(
      { startCursor, maxPages: 8, onBatch: () => Effect.void },
      gate,
    ),
    { turnWaitMs },
  );

test("Central's own 3.5 s gate runs after its shared host lease", async () => {
  // Several sources share a URG lane. A gate inside the lease idled the lane
  // after every request on top of its 3.5 s host gap.
  fixture();
  const chunk = await runWithQueuedHost(
    streamCentralInventory({
      startCursor: CentralCursor.initial,
      maxPages: 8,
      onBatch: () => Effect.void,
    }),
    { turnWaitMs: 0 },
  );
  if (Either.isLeft(chunk.result)) throw chunk.result.left;
  expect(chunk.requests.length).toBeGreaterThan(2);
  const pacing = queuedHostPacing(chunk);
  // The request (instant here) and the 3.5 s gap, in whole test seconds.
  expect(pacing.longestLeaseMs).toBeLessThanOrEqual(4_000);
  // The gap and the gate still both pass before the source's next request.
  expect(pacing.shortestGapMs).toBeGreaterThanOrEqual(7_000);
}, 60_000);

test("Central keeps advancing when every request waits minutes for a shared host turn", async () => {
  // Production URG queue on 2026-11-19: about 20 sources shared one lease, so
  // each request waited about two minutes for its turn.
  const { requested } = fixture();
  let cursor: Cursor = CentralCursor.initial;
  const pages: number[] = [];
  let count = 0;
  while (cursor.phase !== "complete") {
    const chunk = await queuedChunk(cursor, 2 * 60_000);
    if (Either.isLeft(chunk.result)) throw chunk.result.left;
    const result: CentralStreamResult = chunk.result.right;
    pages.push(result.pagesProcessed);
    count = result.count;
    cursor = result.cursor;
    // Every chunk returns its checkpoint and releases each lease in time.
    expect(chunk.elapsedMs).toBeLessThanOrEqual(6 * 60_000);
    expect(chunk.turns.every((turn) => turn.releasedAt !== null)).toBe(true);
  }
  expect(pages).toEqual([2, 2, 2, 2, 2]);
  expect(count).toBe(5000);
  expect(requested).toHaveLength(10);
}, 120_000);

test("a Central chunk started five minutes into its function returns before the function ends", async () => {
  // Workflow starts chunk steps inline up to five minutes into an 800 s
  // function. Four-minute turns must not carry a chunk past the remaining
  // 500 s, less the checkpoint write after it.
  fixture();
  const chunk = await queuedChunk(CentralCursor.initial, 4 * 60_000);
  if (Either.isLeft(chunk.result)) throw chunk.result.left;
  expect(chunk.elapsedMs).toBeLessThanOrEqual(6 * 60_000);
  expect(chunk.result.right.pagesProcessed).toBe(1);
  expect(chunk.result.right.cursor).not.toEqual(CentralCursor.initial);
  expect(chunk.turns).toHaveLength(1);
  expect(chunk.turns[0]?.releasedAt).not.toBeNull();
}, 60_000);

test("a Central chunk without a turn in time is deferred without advancing", async () => {
  const { requested } = fixture();
  const chunk = await queuedChunk(CentralCursor.initial, 7 * 60_000);
  expect(Either.isLeft(chunk.result) && chunk.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(chunk.elapsedMs).toBeLessThanOrEqual(6 * 60_000);
  expect(chunk.turns).toHaveLength(0);
  expect(chunk.cancelled).toBe(1);
  expect(requested).toEqual([]);
}, 60_000);

test("Central defers mid-crawl HTTP 403 with bounded cooldown and preserves in-chunk checkpoints while keeping cold-start 403 fail-closed", async () => {
  const blockedHeaders = {
    server: "nginx/1.28.3 (Ubuntu)",
    "wpo-cache-status": "not cached",
    "x-urg-storage": "LOCAL-GP3",
  };

  // 1. Cold-start HTTP 403 on root fails closed with diagnostics.
  let coldCalls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      coldCalls++;
      return new Response("<h1>403 Forbidden</h1>", {
        status: 403,
        headers: blockedHeaders,
      });
    },
    { preconnect: original.preconnect },
  );
  const coldStart = await Effect.runPromise(
    Effect.either(
      streamCentralInventoryWithRequestGate(
        { maxPages: 4, onBatch: () => Effect.die("must not emit") },
        gate,
      ),
    ),
  );
  expect(coldCalls).toBe(1);
  expect(Either.isLeft(coldStart)).toBe(true);
  if (Either.isLeft(coldStart)) {
    expect(coldStart.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
    expect(coldStart.left.message).toContain("received 403");
    expect(coldStart.left.message).toContain("x-urg-storage=LOCAL-GP3");
  }

  // 2. Mid-crawl HTTP 403 after advancing within a chunk preserves progress
  // as paused and records PausedChunkWait.
  let midChunkCalls = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      midChunkCalls++;
      if (url === CENTRAL_ROOT)
        return new Response(centralFixtureRoot, {
          headers: { "content-type": "text/html" },
        });
      if (url === CENTRAL_MAKES)
        return new Response("<h1>403 Forbidden</h1>", {
          status: 403,
          headers: blockedHeaders,
        });
      throw new Error("Unexpected fixture request " + url);
    },
    { preconnect: original.preconnect },
  );
  const { result: partial, wait } = await PausedChunkWait.around(() =>
    Effect.runPromise(
      PausedChunkWait.bind(
        streamCentralInventoryWithRequestGate(
          { maxPages: 4, onBatch: () => Effect.die("must not emit") },
          gate,
        ),
      ),
    ),
  );
  expect(midChunkCalls).toBe(2);
  expect(partial.status).toBe("paused");
  expect(partial.pagesProcessed).toBe(1);
  expect(partial.cursor.phase).toBe("directory");
  expect(wait).not.toBeNull();
  expect(wait?.cooldown).toEqual({
    ...CENTRAL_MID_CRAWL_403_COOLDOWN,
    retryAfterMs: 0,
  });
  expect(wait?.message).toContain("server=nginx/1.28.3 (Ubuntu)");
  expect(wait?.message).toContain("x-urg-storage=LOCAL-GP3");

  // 3. Mid-crawl HTTP 403 on page 1 of a resumed chunk propagates
  // ProviderNotReadyDeferred with the 10-minute cooldown.
  let resumedCalls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      resumedCalls++;
      return new Response("<h1>403 Forbidden</h1>", {
        status: 403,
        headers: blockedHeaders,
      });
    },
    { preconnect: original.preconnect },
  );
  const resumed = await Effect.runPromise(
    Effect.either(
      streamCentralInventoryWithRequestGate(
        {
          startCursor: partial.cursor,
          maxPages: 4,
          onBatch: () => Effect.die("must not emit"),
        },
        gate,
      ),
    ),
  );
  expect(resumedCalls).toBe(1);
  expect(Either.isLeft(resumed)).toBe(true);
  if (Either.isLeft(resumed)) {
    expect(resumed.left).toBeInstanceOf(ProviderNotReadyDeferred);
    if (resumed.left instanceof ProviderNotReadyDeferred) {
      expect(ProviderChunkClock.cooldownOf(resumed.left)).toEqual({
        ...CENTRAL_MID_CRAWL_403_COOLDOWN,
        retryAfterMs: 0,
      });
    }
    expect(resumed.left.message).toContain("x-urg-storage=LOCAL-GP3");
    expect(resumed.left.message).toContain("403 Forbidden");
  }
});

test("Central resumes yesterday's unfinished checkpoint across 00:00Z within 24h without resetting cursor.day and rejects runs older than 24h", async () => {
  fixture();
  const yesterdayMs = Date.parse("2026-12-24T22:00:00Z");
  const todayWithin24hMs = Date.parse("2026-12-25T04:05:00Z");
  const expiredMs = yesterdayMs + 24 * 60 * 60 * 1000 + 1;

  // Start crawling on 2026-12-24 before midnight until models phase.
  let cursor: Cursor = CentralCursor.initial;
  let startedDay: number | null = null;
  for (let pass = 0; pass < 10; pass += 1) {
    const chunk = await Effect.runPromise(
      streamCentralInventoryWithRequestGate(
        {
          startCursor: cursor,
          now: () => yesterdayMs,
          maxPages: 1,
          onBatch: () => Effect.void,
        },
        gate,
      ),
    );
    cursor = CentralCursor.parse(CentralCursor.serialize(chunk.cursor));
    if (cursor.phase === "models") {
      startedDay = cursor.day;
      break;
    }
  }
  expect(startedDay).not.toBeNull();

  // Overdue (>24h) resumed checkpoint fails closed without emitting.
  let emittedOnExpired = false;
  const expired = await Effect.runPromise(
    Effect.either(
      streamCentralInventoryWithRequestGate(
        {
          startCursor: cursor,
          now: () => expiredMs,
          maxPages: 8,
          onBatch: () =>
            Effect.sync(() => {
              emittedOnExpired = true;
            }),
        },
        gate,
      ),
    ),
  );
  expect(Either.isLeft(expired)).toBe(true);
  expect(emittedOnExpired).toBe(false);

  // Clock 6 minutes behind startedAt (>5m skew) fails closed without emitting.
  let emittedOnFutureSkew = false;
  const futureSkew = await Effect.runPromise(
    Effect.either(
      streamCentralInventoryWithRequestGate(
        {
          startCursor: cursor,
          now: () => yesterdayMs - 6 * 60_000,
          maxPages: 8,
          onBatch: () =>
            Effect.sync(() => {
              emittedOnFutureSkew = true;
            }),
        },
        gate,
      ),
    ),
  );
  expect(Either.isLeft(futureSkew)).toBe(true);
  expect(emittedOnFutureSkew).toBe(false);

  // Clock 1 minute behind startedAt (within 5m tolerance) is accepted as fresh.
  const withinSkew = await Effect.runPromise(
    Effect.either(
      streamCentralInventoryWithRequestGate(
        {
          startCursor: cursor,
          now: () => yesterdayMs - 60_000,
          maxPages: 1,
          onBatch: () => Effect.void,
        },
        gate,
      ),
    ),
  );
  expect(Either.isRight(withinSkew)).toBe(true);

  // Within 24h across 00:00Z resumes cleanly, preserves startedDay, and publishes.
  let finalStatus: "paused" | "complete" = "paused";
  let emittedCount = 0;
  let resumedCursor: Cursor = cursor;
  for (let pass = 0; pass < 20; pass += 1) {
    const chunk = await Effect.runPromise(
      streamCentralInventoryWithRequestGate(
        {
          startCursor: resumedCursor,
          now: () => todayWithin24hMs,
          maxPages: 4,
          onBatch: (batch) =>
            Effect.sync(() => {
              emittedCount += batch.length;
            }),
        },
        gate,
      ),
    );
    resumedCursor = CentralCursor.parse(CentralCursor.serialize(chunk.cursor));
    finalStatus = chunk.status;
    if (resumedCursor.phase !== "complete") {
      expect(resumedCursor.day).toBe(startedDay);
    }
    if (finalStatus === "complete") break;
  }
  expect(finalStatus).toBe("complete");
  expect(emittedCount).toBe(5000);
});
