import { afterEach, expect, test } from "bun:test";
import { Effect, Either } from "effect";
import {
  isDurableSourceCursorTerminal,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./durable-source";
import {
  ScottsCursor,
  SCOTTS_MAX_CURSOR_BYTES,
  type ScottsCursor as Cursor,
} from "./scotts-cursor";
import {
  streamScottsInventory,
  streamScottsInventoryWithRequestGate,
  type ScottsStreamResult,
} from "./scotts-connector";
import type { ScottsCanonicalVehicle } from "./scotts-transform";
import {
  SCOTTS_MAKES,
  SCOTTS_ORIGIN,
  SCOTTS_ROOT,
} from "./scotts-yard-metadata";
import { PausedChunkWait } from "./paused-chunk-wait";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import { SCOTTS_MID_CRAWL_403_COOLDOWN } from "./scotts-client";
import {
  queuedHostPacing,
  runWithQueuedHost,
} from "./provider-host-test-support";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
const document = (body: string) =>
  `<html><body><h1>Scott's Used Parts</h1><a href="tel:9704980662">Call</a><p>938 West Willox Lane, Fort Collins, Colorado 80524. Scott's Used Parts is a full-service supplier of salvaged and used auto parts</p><script>var urgid = 'CC68,XX00'; var apsFrontend = {"makesBrowseUrl":"${SCOTTS_MAKES}#aps-search-by-makes"};</script>${body}</body></html>`;
const directory = (kind: "make" | "model", path: string, label: string) =>
  document(
    `<a class="aps-${kind}-link" href="${SCOTTS_ORIGIN + path}"><span class="aps-make-link__label">${label}</span><span class="aps-make-link__count">800</span></a>`,
  );
function fixture() {
  const cards = Array.from(
    { length: 800 },
    (_, index) =>
      `<div class="aps-la-card-wrapper"><div class="aps-la-card-premium" id="T${index}"><a class="aps-la-card-link-premium" href="${SCOTTS_ORIGIN}/used-parts/ACURA/CL/T${index}/1997"><h3 class="aps-la-title-premium">ACURA CL</h3><p class="aps-la-subtitle-premium--vin">VIN: 1HGCM82633A${String(index).padStart(6, "0")}</p><div class="aps-la-right-val-premium"><span>Year</span>1997</div></a></div></div>`,
  ).join("");
  const pages = new Map([
    [SCOTTS_ROOT, document("")],
    [SCOTTS_MAKES, directory("make", "/used-parts/ACURA", "ACURA")],
    [
      SCOTTS_ORIGIN + "/used-parts/ACURA",
      directory("model", "/used-parts/ACURA/CL", "CL"),
    ],
    [
      SCOTTS_ORIGIN + "/used-parts/ACURA/CL",
      document(
        `<h1>Used ACURA CL</h1><p>Some vehicles may not show parts available if we haven't parted them out yet.</p><div class="aps-la-grid">${cards}</div>`,
      ),
    ],
  ]);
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
}

test("Scotts resumes serialized prefixes and emits once after all closing controls", async () => {
  const { requested } = fixture();
  let cursor: Cursor = ScottsCursor.initial;
  let vehicles: ScottsCanonicalVehicle[] = [];
  let yards = 0;
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamScottsInventoryWithRequestGate(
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
    cursor = ScottsCursor.parse(ScottsCursor.serialize(result.cursor));
    if (result.status === "paused") {
      expect(vehicles).toEqual([]);
      expect(result.accounting.recordsProcessed).toBe(0);
    } else expect(result.count).toBe(800);
  }
  expect(vehicles).toHaveLength(800);
  expect(yards).toBe(1);
  // Opening root, makes, one menu and one model; closing root and makes.
  expect(requested).toHaveLength(6);
  await Effect.runPromise(
    streamScottsInventoryWithRequestGate(
      {
        startCursor: cursor,
        onBatch: () => Effect.die("terminal replay emitted"),
      },
      gate,
    ),
  );
  expect(requested).toHaveLength(6);
});

test("Scotts terminal census cursor is durable terminal evidence and a mid-crawl cursor is not", async () => {
  fixture();
  let cursor: Cursor = ScottsCursor.initial;
  let midWire: string | null = null;
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamScottsInventoryWithRequestGate(
        { startCursor: cursor, maxPages: 2, onBatch: () => Effect.void },
        gate,
      ),
    );
    midWire ??= serializeDurableSourceCursor(result.cursor);
    cursor = ScottsCursor.parse(ScottsCursor.serialize(result.cursor));
  }
  const wire = serializeDurableSourceCursor(cursor);
  const parsed = parseDurableSourceCursor("scotts", wire);
  expect(serializeDurableSourceCursor(parsed)).toBe(wire);
  if (parsed.phase !== "complete") throw new Error("Crawl did not complete");
  expect(parsed.census?.models.length ?? 0).toBeGreaterThan(0);
  expect(isDurableSourceCursorTerminal("scotts", wire)).toBe(true);
  if (midWire === null) throw new Error("Crawl produced no chunk");
  expect(parseDurableSourceCursor("scotts", midWire).phase).not.toBe(
    "complete",
  );
  expect(isDurableSourceCursorTerminal("scotts", midWire)).toBe(false);
});

test("Scotts closing changes and staging failure preserve an unfinished checkpoint", async () => {
  const { pages } = fixture();
  const opening = await Effect.runPromise(
    streamScottsInventoryWithRequestGate(
      { maxPages: 4, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(opening.cursor.phase).toBe("closing");
  pages.set(SCOTTS_ROOT, document("").replace("CC68,XX00", "FOREIGN"));
  await expect(
    Effect.runPromise(
      streamScottsInventoryWithRequestGate(
        {
          startCursor: opening.cursor,
          onBatch: () => Effect.die("must not emit"),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("supplier");
  fixture();
  await expect(
    Effect.runPromise(
      streamScottsInventoryWithRequestGate(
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

test("Scotts rejects corrupted and oversized checkpoints before transport", async () => {
  const { requested } = fixture();
  expect(() =>
    ScottsCursor.parse(" ".repeat(SCOTTS_MAX_CURSOR_BYTES + 1)),
  ).toThrow("2 MiB");
  await expect(
    Effect.runPromise(
      streamScottsInventoryWithRequestGate(
        {
          startCursor: { ...ScottsCursor.initial, checksum: "0".repeat(64) },
          onBatch: () => Effect.void,
        },
        gate,
      ),
    ),
  ).rejects.toThrow("integrity");
  expect(requested).toEqual([]);
});

test("Scotts closing accepts a make directory whose badges drifted", async () => {
  // Runs take hours and donors arrive or leave meanwhile, so make badges can
  // differ between the opening and closing directory reads.
  for (const count of ["799", "801"]) {
    const { pages } = fixture();
    const opening = await Effect.runPromise(
      streamScottsInventoryWithRequestGate(
        { maxPages: 4, onBatch: () => Effect.void },
        gate,
      ),
    );
    const makes = pages.get(SCOTTS_MAKES);
    if (!makes) throw new Error("Make directory fixture missing");
    pages.set(
      SCOTTS_MAKES,
      makes.replace(
        '<span class="aps-make-link__count">800</span>',
        `<span class="aps-make-link__count">${count}</span>`,
      ),
    );
    let emitted = 0;
    const result = await Effect.runPromise(
      streamScottsInventoryWithRequestGate(
        {
          startCursor: opening.cursor,
          onBatch: (batch) =>
            Effect.sync(() => {
              emitted += batch.length;
            }),
        },
        gate,
      ),
    );
    expect(result.status).toBe("complete");
    expect(emitted).toBe(800);
  }
});

test("Scotts closing rejects a make directory that adds, drops, relabels or reorders a make", async () => {
  const other = `<a class="aps-make-link" href="${SCOTTS_ORIGIN}/used-parts/BMW"><span class="aps-make-link__label">BMW</span><span class="aps-make-link__count">1</span></a>`;
  const acura = (label: string) =>
    `<a class="aps-make-link" href="${SCOTTS_ORIGIN}/used-parts/ACURA"><span class="aps-make-link__label">${label}</span><span class="aps-make-link__count">800</span></a>`;
  const changes: [string, string][] = [
    [acura("ACURA"), acura("ACURA") + other],
    [acura("ACURA") + other, acura("ACURA")],
    [acura("ACURA"), acura("ACURA CARS")],
    [acura("ACURA") + other, other + acura("ACURA")],
  ];
  for (const [first, closing] of changes) {
    const { pages } = fixture();
    pages.set(SCOTTS_MAKES, document(first));
    pages.set(
      SCOTTS_ORIGIN + "/used-parts/BMW",
      directory("model", "/used-parts/BMW/X5", "X5"),
    );
    pages.set(
      SCOTTS_ORIGIN + "/used-parts/BMW/X5",
      document(
        `<h1>Used BMW X5</h1><p>Some vehicles may not show parts available if we haven't parted them out yet.</p><div class="aps-la-grid"><div class="aps-la-card-wrapper"><div class="aps-la-card-premium" id="B1"><a class="aps-la-card-link-premium" href="${SCOTTS_ORIGIN}/used-parts/BMW/X5/B1/2001"><h3 class="aps-la-title-premium">BMW X5</h3><p class="aps-la-subtitle-premium--vin">VIN: WBAFB33521LH00001</p><div class="aps-la-right-val-premium"><span>Year</span>2001</div></a></div></div></div>`,
      ),
    );
    let cursor: Cursor = ScottsCursor.initial;
    while (cursor.phase !== "closing" && cursor.phase !== "complete")
      cursor = (
        await Effect.runPromise(
          streamScottsInventoryWithRequestGate(
            { startCursor: cursor, maxPages: 1, onBatch: () => Effect.void },
            gate,
          ),
        )
      ).cursor;
    expect(cursor.phase).toBe("closing");
    pages.set(SCOTTS_MAKES, document(closing));
    await expect(
      Effect.runPromise(
        streamScottsInventoryWithRequestGate(
          {
            startCursor: cursor,
            onBatch: () => Effect.die("Changed catalog must not emit"),
          },
          gate,
        ),
      ),
    ).rejects.toThrow("make graph changed");
  }
});

test("Scotts's own 5 s gate runs after its shared host lease", async () => {
  // Several sources share a URG lane. A gate inside the lease idled the lane
  // after every request on top of its 3.5 s host gap.
  fixture();
  const chunk = await runWithQueuedHost(
    streamScottsInventory({
      startCursor: ScottsCursor.initial,
      maxPages: 6,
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
  expect(pacing.shortestGapMs).toBeGreaterThanOrEqual(8_000);
}, 60_000);

test("Scotts completes a full crawl when every request waits two minutes for a shared host turn", async () => {
  // Production URG queue on 2026-11-19: about 20 sources shared one lease, so
  // each request waited about two minutes for its turn.
  const { requested } = fixture();
  let cursor: Cursor = ScottsCursor.initial;
  const pages: number[] = [];
  let count = 0;
  while (cursor.phase !== "complete") {
    const chunk = await runWithQueuedHost(
      streamScottsInventory({
        startCursor: cursor,
        maxPages: 6,
        onBatch: () => Effect.void,
      }),
      { turnWaitMs: 2 * 60_000 },
    );
    if (Either.isLeft(chunk.result)) throw chunk.result.left;
    const result: ScottsStreamResult = chunk.result.right;
    pages.push(result.pagesProcessed);
    count = result.count;
    cursor = ScottsCursor.parse(ScottsCursor.serialize(result.cursor));
    // Every chunk returns its checkpoint and releases each lease in time.
    expect(result.pagesProcessed).toBeGreaterThan(0);
    expect(chunk.elapsedMs).toBeLessThanOrEqual(3 * 60_000);
    expect(chunk.turns.every((turn) => turn.releasedAt !== null)).toBe(true);
  }
  expect(pages).toEqual([1, 1, 1, 1, 1, 1]);
  expect(count).toBe(800);
  expect(requested).toHaveLength(6);
}, 120_000);

/** Drops the first donor card from a fixture model page. */
const dropFirstCard = (body: string) =>
  body.replace(/<div class="aps-la-card-wrapper">[\s\S]*?<\/div><\/div>/, "");

test("Scotts fails without callbacks when a short model page changes at closing", async () => {
  const { pages, requested } = fixture();
  const modelUrl = SCOTTS_ORIGIN + "/used-parts/ACURA/CL";
  const page = pages.get(modelUrl);
  if (!page) throw new Error("Model fixture missing");
  const short = dropFirstCard(page);
  pages.set(modelUrl, short);
  const opening = await Effect.runPromise(
    streamScottsInventoryWithRequestGate(
      { maxPages: 4, onBatch: () => Effect.die("must not emit") },
      gate,
    ),
  );
  expect(opening.cursor.phase).toBe("closing");
  // A short page that does not repeat at closing is never accepted.
  pages.set(modelUrl, dropFirstCard(short));
  await expect(
    Effect.runPromise(
      streamScottsInventoryWithRequestGate(
        {
          startCursor: opening.cursor,
          onBatch: () => Effect.die("must not emit"),
          onYards: () => Effect.die("must not emit"),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("Closing Scotts model cards for ACURA CL changed");
  expect(requested).toHaveLength(7);
});

test("Scotts defers mid-crawl HTTP 403 with bounded cooldown and preserves in-chunk checkpoints while keeping cold-start 403 fail-closed", async () => {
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
      streamScottsInventoryWithRequestGate(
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
      if (url === SCOTTS_ROOT)
        return new Response(document(""), {
          headers: { "content-type": "text/html" },
        });
      if (url === SCOTTS_MAKES)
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
        streamScottsInventoryWithRequestGate(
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
    ...SCOTTS_MID_CRAWL_403_COOLDOWN,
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
      streamScottsInventoryWithRequestGate(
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
        ...SCOTTS_MID_CRAWL_403_COOLDOWN,
        retryAfterMs: 0,
      });
    }
    expect(resumed.left.message).toContain("x-urg-storage=LOCAL-GP3");
    expect(resumed.left.message).toContain("403 Forbidden");
  }
});

test("Scotts resumes yesterday's unfinished checkpoint across 00:00Z within 24h without resetting cursor.day and rejects runs older than 24h", async () => {
  fixture();
  const yesterdayMs = Date.parse("2026-12-24T22:00:00Z");
  const todayWithin24hMs = Date.parse("2026-12-25T04:05:00Z");
  const expiredMs = yesterdayMs + 24 * 60 * 60 * 1000 + 1;

  // Advance on 2026-12-24 before midnight into models phase.
  let cursor: Cursor = ScottsCursor.initial;
  let startedDay: number | null = null;
  for (let pass = 0; pass < 10; pass += 1) {
    const chunk = await Effect.runPromise(
      streamScottsInventoryWithRequestGate(
        {
          startCursor: cursor,
          now: () => yesterdayMs,
          maxPages: 1,
          onBatch: () => Effect.void,
        },
        gate,
      ),
    );
    cursor = ScottsCursor.parse(ScottsCursor.serialize(chunk.cursor));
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
      streamScottsInventoryWithRequestGate(
        {
          startCursor: cursor,
          now: () => expiredMs,
          maxPages: 6,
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
      streamScottsInventoryWithRequestGate(
        {
          startCursor: cursor,
          now: () => yesterdayMs - 6 * 60_000,
          maxPages: 6,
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
      streamScottsInventoryWithRequestGate(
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
      streamScottsInventoryWithRequestGate(
        {
          startCursor: resumedCursor,
          now: () => todayWithin24hMs,
          maxPages: 2,
          onBatch: (batch) =>
            Effect.sync(() => {
              emittedCount += batch.length;
            }),
        },
        gate,
      ),
    );
    resumedCursor = ScottsCursor.parse(ScottsCursor.serialize(chunk.cursor));
    finalStatus = chunk.status;
    if (resumedCursor.phase !== "complete") {
      expect(resumedCursor.day).toBe(startedDay);
    }
    if (finalStatus === "complete") break;
  }
  expect(finalStatus).toBe("complete");
  expect(emittedCount).toBe(800);
});
