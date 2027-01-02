import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Either } from "effect";
import { soakAviationInventory } from "./aviation-soak.test-support";
import {
  streamAviationInventory,
  streamAviationInventoryWithRequestGate,
  type AviationStreamResult,
} from "./aviation-connector";
import {
  AviationCursor,
  AviationCursorSchema,
  AVIATION_MAX_CURSOR_BYTES,
} from "./aviation-cursor";
import {
  AVIATION_CONTACT,
  AVIATION_MAKES,
  AVIATION_ORIGIN,
  AVIATION_PARTS,
  AVIATION_ROOT,
} from "./aviation-yard-metadata";
import {
  aviationFixtureContact,
  aviationFixtureDirectory,
  aviationFixtureMake,
  aviationFixtureModel,
  aviationFixtureModelPage,
  aviationFixtureRecord,
  aviationFixtureRoot,
} from "./aviation-test-fixtures";
import type { AviationCanonicalVehicle } from "./aviation-transform";
import {
  isDurableSourceCursorTerminal,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./durable-source";
import type { AviationRecord } from "./aviation-parser";
import { MODEL_CENSUS_DAY_MS } from "./model-census";
import {
  AVIATION_MID_CRAWL_403_COOLDOWN,
  AviationProviderError,
} from "./aviation-client";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import { PausedChunkWait } from "./paused-chunk-wait";
import { SHARED_LANE_DEFERRAL_COOLDOWN } from "./shared-provider-host";
import {
  queuedHostPacing,
  runWithQueuedHost,
} from "./provider-host-test-support";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
function transport(arrivals: AviationRecord[] = [aviationFixtureRecord(1)]) {
  const rows = Array.from({ length: 21 }, (_, i) =>
    aviationFixtureRecord(i + 1),
  );
  const bodies = new Map([
    [AVIATION_CONTACT, aviationFixtureContact],
    [AVIATION_ROOT, aviationFixtureRoot(arrivals)],
    [AVIATION_PARTS, aviationFixtureDirectory([aviationFixtureMake], "makes")],
    [AVIATION_MAKES, aviationFixtureDirectory([aviationFixtureMake], "makes")],
    [
      AVIATION_ORIGIN + aviationFixtureMake.path,
      aviationFixtureDirectory([aviationFixtureModel], "models"),
    ],
    [
      AVIATION_ORIGIN + aviationFixtureModel.path,
      aviationFixtureModelPage(rows),
    ],
  ]);
  const urls: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      urls.push(url);
      const body = bodies.get(url);
      if (body === undefined)
        throw new Error("Unexpected native request " + url);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  return { bodies, urls };
}

test("Aviation serializes small chunks and quarantines late cross-surface conflicts before any emission", async () => {
  const conflict = aviationFixtureRecord(1);
  conflict[2] = "ACURA RDX";
  const native = transport([conflict, aviationFixtureRecord(22)]);
  let cursor: AviationCursor = AviationCursor.initial;
  const vehicles: AviationCanonicalVehicle[] = [];
  let requests = 0,
    chunks = 0,
    processed = 0,
    rejected = 0,
    duplicates = 0;
  while (cursor.phase !== "complete") {
    const before = native.urls.length;
    const result = await Effect.runPromise(
      streamAviationInventoryWithRequestGate(
        {
          startCursor: cursor,
          maxPages: 2,
          onBatch: (batch) =>
            Effect.sync(() => {
              vehicles.push(...batch);
            }),
        },
        gate,
      ),
    );
    expect(result.pagesProcessed).toBe(native.urls.length - before);
    expect(result.pagesProcessed).toBeLessThanOrEqual(2);
    if (result.status === "paused") {
      expect(result.count).toBe(0);
      expect(result.accounting.recordsProcessed).toBe(0);
      expect(vehicles).toHaveLength(0);
    }
    const wire: unknown = JSON.parse(JSON.stringify(result.cursor));
    cursor = AviationCursorSchema.parse(wire);
    chunks++;
    requests += result.pagesProcessed;
    processed += result.accounting.recordsProcessed;
    rejected += result.accounting.recordsRejected;
    duplicates += result.accounting.duplicateVehicles;
  }
  // Opening contact, root, parts, makes, one menu and one model; closing
  // contact, makes and the model, whose 21 cards differ from its badge of 20.
  expect(chunks).toBe(5);
  expect(requests).toBe(9);
  expect(processed).toBe(23);
  expect(rejected).toBe(2);
  expect(duplicates).toBe(0);
  expect(vehicles).toHaveLength(21);
  expect(new Set(vehicles.map((v) => v.vin)).size).toBe(21);
  expect(vehicles.some((v) => v.vin === conflict[0])).toBe(false);
  expect(
    native.urls.some(
      (url) => url.includes("/inventory/") || url.includes("/images/"),
    ),
  ).toBe(false);
});

test("Aviation publishes its model census when the root shows no recent arrivals", async () => {
  const native = transport();
  native.bodies.set(
    AVIATION_ROOT,
    readFileSync(
      `${import.meta.dir}/aviation-test-fixtures/root-no-arrivals.html`,
      "utf8",
    ),
  );
  const vehicles: AviationCanonicalVehicle[] = [];
  let cursor: AviationCursor = AviationCursor.initial;
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamAviationInventoryWithRequestGate(
        {
          startCursor: cursor,
          maxPages: 8,
          onBatch: (batch) =>
            Effect.sync(() => {
              vehicles.push(...batch);
            }),
        },
        gate,
      ),
    );
    cursor = AviationCursorSchema.parse(
      JSON.parse(JSON.stringify(result.cursor)),
    );
  }
  expect(vehicles).toHaveLength(21);
});

test("Aviation durable terminal evidence accepts only the closed census cursor of a real crawl", async () => {
  transport();
  let cursor: AviationCursor = AviationCursor.initial;
  const wires: string[] = [];
  while (cursor.phase !== "complete") {
    const result: AviationStreamResult = await Effect.runPromise(
      streamAviationInventoryWithRequestGate(
        { startCursor: cursor, maxPages: 2, onBatch: () => Effect.void },
        gate,
      ),
    );
    const wire: string = serializeDurableSourceCursor(result.cursor);
    wires.push(wire);
    cursor = parseDurableSourceCursor("aviation", wire);
  }
  const midWire = wires.at(0);
  const wire = wires.at(-1);
  if (midWire === undefined || wire === undefined || wires.length < 2)
    throw new Error("Expected a chunked Aviation crawl");
  expect(serializeDurableSourceCursor(cursor)).toBe(wire);
  if (cursor.phase !== "complete" || cursor.census === undefined)
    throw new Error("Expected a terminal Aviation census");
  expect(cursor.census.models.length).toBeGreaterThan(0);
  expect(isDurableSourceCursorTerminal("aviation", wire)).toBe(true);
  expect(parseDurableSourceCursor("aviation", midWire).phase).not.toBe(
    "complete",
  );
  expect(isDurableSourceCursorTerminal("aviation", midWire)).toBe(false);
});

test("Aviation rejects tampered prefix, checksum and foreign native graph before fetching", async () => {
  const native = transport();
  const first = await Effect.runPromise(
    streamAviationInventoryWithRequestGate(
      { maxPages: 4, onBatch: () => Effect.void },
      gate,
    ),
  );
  if (first.cursor.phase === "complete")
    throw new Error("Expected paused directory checkpoint");
  const progress = first.cursor;
  expect(() =>
    AviationCursorSchema.parse({
      ...progress,
      requests: progress.requests + 1,
    }),
  ).toThrow("integrity");
  expect(() =>
    AviationCursor.checkpoint({
      ...progress,
      requests: progress.requests + 1,
    }),
  ).toThrow("request accounting");
  expect(() =>
    AviationCursor.checkpoint({
      ...progress,
      makes: progress.makes.map((m) => ({
        ...m,
        path: "https://example.com/foreign",
      })),
    }),
  ).toThrow("destination");
  const before = native.urls.length;
  await expect(
    Effect.runPromise(
      streamAviationInventoryWithRequestGate(
        {
          startCursor: { ...first.cursor, checksum: "0".repeat(64) },
          onBatch: () => Effect.void,
        },
        gate,
      ),
    ),
  ).rejects.toThrow("integrity");
  expect(native.urls).toHaveLength(before);
});

test("Aviation cursor codec checks UTF-8 wire size before JSON decoding and preserves typed phases", () => {
  expect(
    AviationCursor.parse(AviationCursor.serialize(AviationCursor.initial)),
  ).toEqual(AviationCursor.initial);
  const complete: AviationCursor = {
    source: "aviation",
    version: 1,
    phase: "complete",
  };
  expect(AviationCursor.parse(AviationCursor.serialize(complete))).toEqual(
    complete,
  );
  expect(() =>
    AviationCursor.parse(" ".repeat(AVIATION_MAX_CURSOR_BYTES + 1)),
  ).toThrow("exceeds 4 MiB");
  expect(() =>
    AviationCursor.parse('"' + "é".repeat(AVIATION_MAX_CURSOR_BYTES / 2) + '"'),
  ).toThrow("exceeds 4 MiB");
  expect(() => AviationCursor.parse("{")).toThrow("not valid JSON");
  expect(() =>
    AviationCursor.parse('{"source":"foreign","version":1,"phase":"complete"}'),
  ).toThrow();
});

test("Aviation changed closing make directory fails without emission or an advanced checkpoint", async () => {
  const native = transport();
  const first = await Effect.runPromise(
    streamAviationInventoryWithRequestGate(
      { maxPages: 6, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(first.status).toBe("paused");
  native.bodies.set(
    AVIATION_MAKES,
    aviationFixtureDirectory(
      [
        aviationFixtureMake,
        { path: "/used-parts/AUDI", label: "AUDI", count: 1 },
      ],
      "makes",
    ),
  );
  let callbacks = 0;
  await expect(
    Effect.runPromise(
      streamAviationInventoryWithRequestGate(
        {
          startCursor: first.cursor,
          maxPages: 8,
          onBatch: () =>
            Effect.sync(() => {
              callbacks++;
            }),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("Closing Aviation make directory");
  expect(callbacks).toBe(0);
  expect(first.cursor.phase).not.toBe("complete");
});

// Dec 12, 2026: one INFINITI donor left during the 57-minute crawl, so the
// closing directory read 37 where the opening read 38 and the run was rejected.
test("Aviation closing make directory accepts make badge drift from inventory turnover", async () => {
  const native = transport();
  const first = await Effect.runPromise(
    streamAviationInventoryWithRequestGate(
      { maxPages: 6, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(first.status).toBe("paused");
  native.bodies.set(
    AVIATION_MAKES,
    aviationFixtureDirectory(
      [{ ...aviationFixtureMake, count: aviationFixtureMake.count - 1 }],
      "makes",
    ),
  );
  const vehicles: AviationCanonicalVehicle[] = [];
  const result = await Effect.runPromise(
    streamAviationInventoryWithRequestGate(
      {
        startCursor: first.cursor,
        maxPages: 8,
        onBatch: (batch) =>
          Effect.sync(() => {
            vehicles.push(...batch);
          }),
      },
      gate,
    ),
  );
  expect(result.status).toBe("complete");
  expect(vehicles).toHaveLength(21);
});

test("Aviation first HTTP failure has no retry and complete cursors perform no requests", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return new Response("unavailable", {
        status: 503,
        headers: { "content-type": "text/html" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  await expect(
    Effect.runPromise(
      streamAviationInventoryWithRequestGate(
        { onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("503");
  expect(requests).toBe(1);
  const result = await Effect.runPromise(
    streamAviationInventoryWithRequestGate(
      {
        startCursor: { source: "aviation", version: 1, phase: "complete" },
        onBatch: () => Effect.void,
      },
      gate,
    ),
  );
  expect(result.status).toBe("complete");
  expect(result.pagesProcessed).toBe(0);
  expect(requests).toBe(1);
  await expect(
    Effect.runPromise(
      streamAviationInventoryWithRequestGate(
        { maxPages: 0, onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("budget");
  expect(requests).toBe(1);
});

test("Aviation production soak round-trips every chunk and preserves terminal disjoint accounting", async () => {
  const native = transport();
  let emitted = 0;
  const result = await soakAviationInventory(
    (startCursor, maxPages) =>
      Effect.runPromise(
        streamAviationInventoryWithRequestGate(
          {
            startCursor,
            maxPages,
            onBatch: (vehicles) =>
              Effect.sync(() => {
                emitted += vehicles.length;
              }),
          },
          gate,
        ),
      ),
    20,
    3,
  );
  expect(result.status).toBe("complete");
  expect(result.cursor.phase).toBe("complete");
  expect(result.pagesProcessed).toBe(native.urls.length);
  // The model's 21 cards differ from its badge of 20, so closing re-reads it.
  expect(result.pagesProcessed).toBe(9);
  expect(result.count).toBe(emitted);
  expect(result.count).toBe(21);
  expect(result.accounting).toEqual({
    recordsProcessed: 22,
    recordsExcluded: 0,
    recordsRejected: 0,
    duplicateVehicles: 1,
  });
});

test("Aviation soak rejects paused presence/accounting and a chunk exceeding its remaining request budget", async () => {
  transport();
  await expect(
    soakAviationInventory(
      async (startCursor, maxPages) => {
        const result = await Effect.runPromise(
          streamAviationInventoryWithRequestGate(
            { startCursor, maxPages, onBatch: () => Effect.void },
            gate,
          ),
        );
        return { ...result, observedVins: [aviationFixtureRecord(1)[0]] };
      },
      20,
      // Four GETs pause the nine-GET run after its first chunk.
      4,
    ),
  ).rejects.toThrow("paused chunk emitted");
  await expect(
    soakAviationInventory(
      async (startCursor, maxPages) =>
        Effect.runPromise(
          streamAviationInventoryWithRequestGate(
            {
              startCursor,
              maxPages: maxPages === 1 ? 2 : maxPages,
              onBatch: () => Effect.void,
            },
            gate,
          ),
        ),
      5,
      4,
    ),
  ).rejects.toThrow("request progress");
});

test("Aviation completes a full crawl when every request waits two minutes for a shared host turn", async () => {
  // Production URG queue on 2026-11-19: about 20 sources shared one lease, so
  // each request waited about two minutes for its turn.
  const native = transport();
  let cursor: AviationCursor = AviationCursor.initial;
  const pages: number[] = [];
  let count = 0;
  while (cursor.phase !== "complete") {
    const chunk = await runWithQueuedHost(
      streamAviationInventory({
        startCursor: cursor,
        maxPages: 8,
        onBatch: () => Effect.void,
      }),
      { turnWaitMs: 2 * 60_000 },
    );
    if (Either.isLeft(chunk.result)) throw chunk.result.left;
    const result: AviationStreamResult = chunk.result.right;
    pages.push(result.pagesProcessed);
    count = result.count;
    cursor = AviationCursorSchema.parse(
      JSON.parse(JSON.stringify(result.cursor)),
    );
    // Every chunk returns its checkpoint and releases each lease in time.
    expect(result.pagesProcessed).toBeGreaterThan(0);
    expect(chunk.elapsedMs).toBeLessThanOrEqual(3 * 60_000);
    expect(chunk.turns.every((turn) => turn.releasedAt !== null)).toBe(true);
  }
  // Closing re-reads the model, whose 21 cards differ from its badge of 20.
  expect(pages).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1]);
  expect(count).toBe(21);
  expect(native.urls).toHaveLength(9);
}, 120_000);

test("Aviation's own 3.5 s gate runs after its shared host lease", async () => {
  // Five sources share URG's AWS lane. Keeping the 3.5 s client gate outside
  // the lease matches URG's gap in containers without holding the shared lease.
  transport();
  const chunk = await runWithQueuedHost(
    streamAviationInventory({
      startCursor: AviationCursor.initial,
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
  // Both the 3.5 s host gap and the 3.5 s client gate pass before the next request.
  expect(pacing.shortestGapMs).toBeGreaterThanOrEqual(6_500);
}, 60_000);

test("Aviation confirms a model read with fewer cards than its badge at closing", async () => {
  const native = transport();
  // The badges promise one more donor than the 21 cards the model page lists.
  const makes = aviationFixtureDirectory(
    [{ ...aviationFixtureMake, count: 22 }],
    "makes",
  );
  native.bodies.set(AVIATION_PARTS, makes);
  native.bodies.set(AVIATION_MAKES, makes);
  native.bodies.set(
    AVIATION_ORIGIN + aviationFixtureMake.path,
    aviationFixtureDirectory(
      [{ ...aviationFixtureModel, count: 22 }],
      "models",
    ),
  );
  const modelUrl = AVIATION_ORIGIN + aviationFixtureModel.path;
  const key = JSON.stringify([
    aviationFixtureMake.path,
    aviationFixtureMake.label,
    aviationFixtureModel.path,
    aviationFixtureModel.label,
  ]);
  // Cold on day, then incremental on day + 1 and day + 2.
  const day = 600;
  const now = () => day * MODEL_CENSUS_DAY_MS;
  const confirmed = (cursor: AviationCursor) => {
    if (cursor.phase !== "complete" || !cursor.census)
      throw new Error("Expected a terminal Aviation census");
    return cursor.census.models.find((e) => e.key === key)?.confirmed;
  };
  const run = async (
    startCursor: AviationCursor,
    previousCursor: unknown,
    runDay: number,
  ) =>
    Effect.runPromise(
      streamAviationInventoryWithRequestGate(
        {
          startCursor,
          previousCursor,
          now: () => runDay * MODEL_CENSUS_DAY_MS,
          maxPages: 8,
          onBatch: () => Effect.void,
        },
        gate,
      ),
    );
  // Opening contact, root, parts, makes, one menu and one model; closing
  // contact and makes, then the short model page once more.
  const paused = await run(AviationCursor.initial, null, day);
  expect(paused.status).toBe("paused");
  expect(paused.pagesProcessed).toBe(8);
  const complete = await run(paused.cursor, null, day);
  expect(complete.status).toBe("complete");
  expect(complete.pagesProcessed).toBe(1);
  expect(native.urls).toHaveLength(9);
  expect(native.urls.filter((url) => url === modelUrl)).toHaveLength(2);
  expect(native.urls.at(-1)).toBe(modelUrl);
  expect(complete.warnings).toContain(
    "Aviation Read 1 of 1 model pages (cold 1); carried 0.",
  );
  // A cold run never confirms a short page, even after an identical re-read.
  expect(confirmed(complete.cursor)).toBe(false);

  // The next incremental run reads the short page again and closing re-reads
  // it: the same nine requests, and this run confirms it.
  const shortFrom = native.urls.length;
  const shortPaused = await run(
    AviationCursor.initial,
    complete.cursor,
    day + 1,
  );
  expect(shortPaused.status).toBe("paused");
  expect(shortPaused.pagesProcessed).toBe(8);
  const shortRead = await run(shortPaused.cursor, complete.cursor, day + 1);
  expect(shortRead.status).toBe("complete");
  expect(shortRead.pagesProcessed).toBe(1);
  expect(native.urls.length - shortFrom).toBe(9);
  expect(
    native.urls.slice(shortFrom).filter((url) => url === modelUrl),
  ).toHaveLength(2);
  expect(native.urls.at(-1)).toBe(modelUrl);
  expect(shortRead.warnings).toContain(
    "Aviation Read 1 of 1 model pages (short 1); carried 0.",
  );
  expect(confirmed(shortRead.cursor)).toBe(true);

  // A confirmed short page is still read the next day (an unchanged badge
  // proves nothing about its cards). It repeats its confirmed evidence, so
  // closing does not re-read it: eight requests, one chunk.
  const dailyFrom = native.urls.length;
  const daily = await run(AviationCursor.initial, shortRead.cursor, day + 2);
  expect(daily.status).toBe("complete");
  expect(daily.pagesProcessed).toBe(8);
  expect(native.urls.length - dailyFrom).toBe(8);
  expect(
    native.urls.slice(dailyFrom).filter((url) => url === modelUrl),
  ).toHaveLength(1);
  expect(daily.warnings).toContain(
    "Aviation Read 1 of 1 model pages (daily 1); carried 0.",
  );
  expect(confirmed(daily.cursor)).toBe(true);

  // A short page that does not repeat at closing is never accepted.
  const opening = await run(AviationCursor.initial, null, day);
  expect(opening.status).toBe("paused");
  native.bodies.set(
    modelUrl,
    aviationFixtureModelPage(
      Array.from({ length: 20 }, (_, i) => aviationFixtureRecord(i + 1)),
    ),
  );
  let callbacks = 0;
  const before = native.urls.length;
  await expect(
    Effect.runPromise(
      streamAviationInventoryWithRequestGate(
        {
          startCursor: opening.cursor,
          now,
          maxPages: 8,
          onBatch: () =>
            Effect.sync(() => {
              callbacks++;
            }),
          onYards: () =>
            Effect.sync(() => {
              callbacks++;
            }),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("Closing Aviation model list ILX");
  expect(callbacks).toBe(0);
  expect(native.urls.slice(before)).toEqual([modelUrl]);
});

test("Aviation refused after its chunk advanced returns the checkpoint with the refusal's wait", async () => {
  transport();
  const served = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) =>
      ++requests === 2
        ? new Response("slow down", {
            status: 429,
            headers: { "content-type": "text/html", "retry-after": "600" },
          })
        : served(input, init),
    { preconnect: originalFetch.preconnect },
  );
  const { result, wait } = await PausedChunkWait.around(() =>
    Effect.runPromise(
      PausedChunkWait.bind(
        streamAviationInventoryWithRequestGate(
          { onBatch: () => Effect.void },
          gate,
        ),
      ),
    ),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(1);
  expect(requests).toBe(2);
  expect(wait?.cooldown).toEqual({
    ...SHARED_LANE_DEFERRAL_COOLDOWN,
    retryAfterMs: 600_000,
  });
});

test("Aviation cold-start HTTP 403 fails closed while mid-crawl /used-parts/ HTTP 403 defers and preserves checkpoints", async () => {
  const native = transport();
  const modelUrl = AVIATION_ORIGIN + aviationFixtureModel.path;
  const blockedHeaders = {
    "content-type": "text/html",
    server: "nginx/1.28.3 (Ubuntu)",
    "wpo-cache-status": "not cached",
    "x-urg-storage": "LOCAL-GP3",
  };

  // 1. Cold-start chunk-1 HTTP 403 on contact page fails closed with AviationProviderError.
  let coldCalls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      coldCalls += 1;
      return new Response("<h1>403 Forbidden</h1>", {
        status: 403,
        headers: blockedHeaders,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const coldStart = await Effect.runPromise(
    Effect.either(
      streamAviationInventoryWithRequestGate(
        { maxPages: 4, onBatch: () => Effect.die("unexpected staging") },
        gate,
      ),
    ),
  );
  expect(coldCalls).toBe(1);
  expect(Either.isLeft(coldStart)).toBe(true);
  if (Either.isLeft(coldStart)) {
    expect(coldStart.left).toBeInstanceOf(AviationProviderError);
    expect(coldStart.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
    expect(coldStart.left.message).toContain("received 403");
    expect(coldStart.left.message).toContain("x-urg-storage=LOCAL-GP3");
  }

  // 2. Mid-crawl HTTP 403 on /used-parts/ACURA/ILX pauses and records PausedChunkWait.
  let midChunkCalls = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const target =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      midChunkCalls += 1;
      if (target === modelUrl)
        return new Response("<h1>403 Forbidden</h1>", {
          status: 403,
          headers: blockedHeaders,
        });
      const body = native.bodies.get(target);
      if (body === undefined)
        throw new Error("Unexpected native request " + target);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { result: partial, wait } = await PausedChunkWait.around(() =>
    Effect.runPromise(
      PausedChunkWait.bind(
        streamAviationInventoryWithRequestGate(
          { maxPages: 8, onBatch: () => Effect.die("unexpected staging") },
          gate,
        ),
      ),
    ),
  );
  // contact, root, parts, makes, make menu succeed (5 pages); model page returns 403.
  expect(midChunkCalls).toBe(6);
  expect(partial.status).toBe("paused");
  expect(partial.pagesProcessed).toBe(5);
  expect(partial.cursor.phase).toBe("models");
  expect(wait).not.toBeNull();
  expect(wait?.cooldown).toEqual({
    ...AVIATION_MID_CRAWL_403_COOLDOWN,
    retryAfterMs: 0,
  });
  expect(wait?.message).toContain(modelUrl);
  expect(wait?.message).toContain("x-urg-storage=LOCAL-GP3");

  // 3. Resumed chunk page-1 HTTP 403 on /used-parts/ACURA/ILX propagates ProviderNotReadyDeferred.
  let resumedCalls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      resumedCalls += 1;
      return new Response("<h1>403 Forbidden</h1>", {
        status: 403,
        headers: blockedHeaders,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const resumedDeferred = await Effect.runPromise(
    Effect.either(
      streamAviationInventoryWithRequestGate(
        {
          startCursor: partial.cursor,
          maxPages: 8,
          onBatch: () => Effect.die("unexpected staging"),
        },
        gate,
      ),
    ),
  );
  expect(resumedCalls).toBe(1);
  expect(Either.isLeft(resumedDeferred)).toBe(true);
  if (Either.isLeft(resumedDeferred)) {
    expect(resumedDeferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    expect(
      ProviderChunkClock.cooldownOf(
        resumedDeferred.left as ProviderNotReadyDeferred,
      ),
    ).toEqual({ ...AVIATION_MID_CRAWL_403_COOLDOWN, retryAfterMs: 0 });
    expect(resumedDeferred.left.message).toContain(modelUrl);
    expect(resumedDeferred.left.message).toContain("403 Forbidden");
  }
});
