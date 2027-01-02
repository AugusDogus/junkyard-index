import { describe, expect, test } from "bun:test";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import { boatReader, BoatReaderError, type BoatReader } from "./boat-reader";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { ProviderTurnDeferred } from "./provider-chunk-clock";
import { readUrgiisPage, type UrgiisError } from "./urgiis-client";
import { UrgiisCursor, URGIIS_MAX_REQUESTS } from "./urgiis-cursor";
import { streamUrgiisRun, type UrgiisRunResult } from "./urgiis-run";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
import {
  URGIIS_ACTIVE_BOAT_TENANTS,
  urgiisActiveBoatTenants,
  UrgiisTenant,
} from "./urgiis-tenant";
import {
  crawlFixtures,
  fixturePage,
  fixtureTenant,
  FIXTURE_CENSUS_REQUESTS,
} from "./urgiis-tenant-test-fixtures";

const now = Date.UTC(2026, 10, 16);
const tenants = ["alpha", "beta", "gamma", "delta", "epsilon"].map(
  fixtureTenant,
);
const page = (url: string, tenant: UrgiisTenant) =>
  Effect.sync(() => fixturePage(url, tenant));
const crawl = (options: Partial<Parameters<typeof crawlFixtures>[0]> = {}) =>
  crawlFixtures({
    tenants,
    store: IngestionSnapshotStore.memory(),
    now,
    ...options,
  });
const activeCodes = (cursor: UrgiisRunCursor) =>
  cursor.phase === "complete" ? [] : cursor.active.map((a) => a.code);
const refused = (retryAfterMs: number): UrgiisError => ({
  tag: "UrgiisError",
  kind: "blocked",
  operation: "fixture",
  status: 429,
  retryAfterMs,
  message: "fixture refused",
});

describe("a run over several tenants", () => {
  test("reads three at once, each tenant's pages one at a time and in order", async () => {
    const reading = new Set<string>();
    let most = 0;
    const active: string[][] = [];
    let accepted = 0;
    const result = await crawl({
      readPage: (url, tenant) =>
        Effect.gen(function* () {
          expect(reading.has(tenant.code)).toBe(false);
          reading.add(tenant.code);
          most = Math.max(most, reading.size);
          yield* Effect.sleep(1);
          reading.delete(tenant.code);
          return fixturePage(url, tenant);
        }),
      onChunk: (chunk, before) => {
        active.push(activeCodes(chunk.cursor));
        // One tenant's cars per chunk, as in a serial run.
        expect([0, 4]).toContain(chunk.count);
        accepted += UrgiisRunCursor.finished(before, chunk.cursor).length;
      },
    });
    expect(most).toBe(3);
    expect(accepted).toBe(tenants.length);
    expect(active[0]).toEqual(["alpha", "beta", "gamma"]);
    expect(result.cursor.completed.map((c) => c.code)).toEqual(
      tenants.map((t) => t.code),
    );
    expect(result.reads).toHaveLength(tenants.length * FIXTURE_CENSUS_REQUESTS);
    expect(result.cursor.requests).toBe(result.reads.length);
    // Handed over in tenant order, though tenants finish side by side.
    expect([...new Set(result.vehicles.map((v) => v.locationCode))]).toEqual(
      tenants.map((t) => t.yard.code),
    );
    // The same cars and requests as each tenant crawled alone.
    for (const tenant of tenants) {
      const alone = await crawl({ tenants: [tenant] });
      expect(
        result.reads.filter((url) => url.startsWith(tenant.origin + "/")),
      ).toEqual(alone.reads);
      expect(
        result.vehicles.filter((v) => v.locationCode === tenant.yard.code),
      ).toEqual(alone.vehicles);
    }
  });

  test("resumes every active tenant exactly where a chunk stopped", async () => {
    const checkpoints: UrgiisRunCursor[] = [];
    const store = IngestionSnapshotStore.memory();
    const whole = await crawl({
      store,
      onChunk: (_, before) => checkpoints.push(before),
    });
    const middle = checkpoints.filter(
      (cursor) => activeCodes(cursor).length === 3,
    );
    expect(middle.length).toBeGreaterThan(2);
    // `before` cursors were already through the wire. Resume from each.
    for (const cursor of middle) {
      const resumed = await crawl({ store, resume: cursor });
      expect(resumed.reads).toHaveLength(
        whole.cursor.requests - cursor.requests,
      );
      expect(resumed.cursor.requests).toBe(whole.cursor.requests);
      expect(resumed.cursor.completed).toEqual(whole.cursor.completed);
      expect(resumed.cursor.stateHash).toBe(whole.cursor.stateHash);
    }
  });

  test("a car two yards list goes to the first in tenant order, whichever finishes first", async () => {
    const [alpha, beta] = tenants;
    if (!alpha || !beta) throw new Error("Missing fixture yards");
    for (const slow of ["alpha", "beta"]) {
      let chunk = 0;
      const finished: string[] = [];
      const result = await crawl({
        readPage: (url, tenant) =>
          tenant.code === slow && chunk < 8
            ? Effect.fail(
                new ProviderTurnDeferred({
                  host: slow,
                  stage: "wait",
                  elapsedMs: 0,
                  queuedMs: 0,
                }),
              )
            : Effect.sync(() =>
                fixturePage(
                  url,
                  tenant,
                  tenant === beta
                    ? [{ tenant: alpha, vin: 0, stock: "SHARED" }]
                    : [],
                ),
              ),
        onChunk: (after, before) => {
          chunk++;
          finished.push(
            ...UrgiisRunCursor.finished(before, after.cursor).map(
              (c) => c.code,
            ),
          );
        },
      });
      expect(finished.at(-1)).toBe(slow);
      // The Worker and the snapshot both keep a VIN's first yard.
      const owners = new Map<string, string>();
      for (const car of result.vehicles)
        if (!owners.has(car.vin)) owners.set(car.vin, car.locationCode);
      const shared = result.vehicles.filter(
        (car, i, all) => all.findIndex((c) => c.vin === car.vin) !== i,
      );
      expect(shared).toHaveLength(1);
      expect(owners.get(shared[0]?.vin ?? "")).toBe("alpha");
    }
  });

  test("hands over every tenant's rejected, duplicate and observed counts", async () => {
    // Ten more good cars, one listed twice, and one VIN on two stocks, which
    // rejects both cards but still shows that VIN is there.
    const extra = (tenant: UrgiisTenant) => [
      ...Array.from({ length: 20 }, (_, i) => ({
        tenant,
        vin: 10 + i,
        stock: `E${i}`,
      })),
      { tenant, vin: 10, stock: "E0" },
      { tenant, vin: 40, stock: "X1" },
      { tenant, vin: 40, stock: "X2" },
    ];
    const readPage = (url: string, tenant: UrgiisTenant) =>
      Effect.sync(() => fixturePage(url, tenant, extra(tenant)));
    const totals = async (list: readonly UrgiisTenant[]) => {
      const sum = { count: 0, processed: 0, rejected: 0, duplicates: 0 };
      const observed: string[] = [];
      await crawl({
        tenants: list,
        readPage,
        onChunk: ({ count, accounting, observedVins }) => {
          sum.count += count;
          sum.processed += accounting.recordsProcessed;
          sum.rejected += accounting.recordsRejected;
          sum.duplicates += accounting.duplicateVehicles;
          observed.push(...observedVins);
        },
      });
      return { ...sum, observed };
    };
    const one = await totals(tenants.slice(0, 1));
    expect(one).toMatchObject({
      count: 24,
      processed: 27,
      rejected: 2,
      duplicates: 1,
    });
    expect(one.observed).toHaveLength(1);
    const all = await totals(tenants);
    expect(all).toMatchObject({
      count: 24 * 5,
      processed: 27 * 5,
      rejected: 2 * 5,
      duplicates: 5,
    });
    expect(new Set(all.observed).size).toBe(5);
  });

  test("the run's own deadline fails the chunk once, without handing anything over", async () => {
    let handedOver = 0;
    const result = await Effect.runPromise(
      streamUrgiisRun({
        tenants,
        now: now + 4 * 24 * 3600_000,
        startCursor: await (async () => {
          const { cursor } = await Effect.runPromise(
            streamUrgiisRun({
              tenants,
              now,
              readPage: page,
              onBatch: () => Effect.void,
            }),
          );
          return cursor;
        })(),
        readPage: () => Effect.die("No page may be read"),
        onBatch: () => Effect.sync(() => void handedOver++),
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("deadline");
    expect(handedOver).toBe(0);
  });

  test("a run out of requests stops before reading, not before handing over", async () => {
    const spent = (completed: { code: string; blocked: string }[]) => {
      const initial = UrgiisRunCursor.initial(tenants);
      if (initial.phase === "complete") throw new Error("Expected a crawl");
      return UrgiisRunCursor.checkpoint(
        {
          ...initial,
          startedAt: now,
          asOf: now,
          runKind: "cold",
          requests: URGIIS_MAX_REQUESTS,
          completed,
        },
        tenants,
      );
    };
    const run = (startCursor: UrgiisRunCursor) =>
      Effect.runPromise(
        Effect.either(
          streamUrgiisRun({
            tenants,
            now,
            startCursor,
            readPage: () => Effect.die("No page may be read"),
            onBatch: () => Effect.void,
          }),
        ),
      );
    const refusedRun = await run(spent([]));
    expect(refusedRun._tag === "Left" && String(refusedRun.left)).toBeTruthy();
    expect(JSON.stringify(refusedRun)).toContain("whole-run budget");
    const finishing = await run(
      spent(tenants.map((t) => ({ code: t.code, blocked: "fixture" }))),
    );
    expect(finishing._tag === "Right" && finishing.right.status).toBe(
      "complete",
    );
  });

  test("ends in the terminal cursor a serial run ends with", async () => {
    const { cursor } = await crawl();
    expect(cursor.version).toBe(2);
    expect(
      UrgiisCursor.fromWire(
        UrgiisRunCursor.serialize(cursor, tenants),
        tenants,
      ),
    ).toEqual(cursor);
  });

  test("a blocked tenant ends alone while the others finish", async () => {
    const result = await crawl({
      readPage: (url, tenant) =>
        tenant.code === "beta" && url.endsWith("/parts/ACURA/ILX/")
          ? Effect.fail(refused(0))
          : page(url, tenant),
    });
    expect(result.cursor.completed).toEqual(
      tenants.map((t) =>
        t.code === "beta"
          ? { code: "beta", blocked: "fixture refused" }
          : { code: t.code, accepted: 4 },
      ),
    );
    expect(new Set(result.vehicles.map((v) => v.locationCode))).toEqual(
      new Set(["alpha", "gamma", "delta", "epsilon"]),
    );
  });

  test("a cooling tenant waits alone; the run sleeps only when nothing else can read", async () => {
    const start = async (list: readonly UrgiisTenant[]) => {
      let refusals = 0;
      const readPage = (url: string, tenant: UrgiisTenant) => {
        if (tenant.code !== "alpha") return page(url, tenant);
        refusals++;
        return Effect.fail(refused(3600_000));
      };
      let cursor = UrgiisRunCursor.initial(list);
      let state: unknown;
      for (let chunk = 0; chunk < 40; chunk++) {
        const result = await Effect.runPromise(
          streamUrgiisRun({
            tenants: list,
            startCursor: cursor,
            censusState: state,
            now,
            readPage,
            onBatch: () => Effect.void,
          }),
        );
        state = result.checkpointState ?? state;
        cursor = result.cursor;
        if (cursor.phase === "complete" || cursor.retryAt !== undefined) break;
      }
      return { cursor, refusals };
    };
    const { cursor, refusals } = await start(tenants);
    expect(refusals).toBe(1);
    expect(cursor.completed.map((c) => c.code)).toEqual(
      tenants.slice(1).map((t) => t.code),
    );
    expect(cursor.retryAt).toBe(now + 3600_000);
  });

  test("does not sleep on a cooldown while a finished tenant waits to be handed over", async () => {
    const three = tenants.slice(0, 3);
    const sleeps: [number, boolean][] = [];
    let cursor = UrgiisRunCursor.initial(three);
    let state: unknown;
    while (cursor.phase !== "complete" && cursor.retryAt === undefined) {
      const result = await Effect.runPromise(
        streamUrgiisRun({
          tenants: three,
          startCursor: cursor,
          censusState: state,
          now,
          readPage: (url, tenant) =>
            tenant.code === "gamma"
              ? Effect.fail(refused(3600_000))
              : page(url, tenant),
          onBatch: () => Effect.void,
        }),
      );
      state = result.checkpointState ?? state;
      cursor = result.cursor;
      if (cursor.phase !== "complete" && cursor.completed.length === 2)
        sleeps.push([cursor.emitted, cursor.retryAt !== undefined]);
    }
    // Alpha and beta finish in one chunk; beta's cars follow in the next.
    expect(sleeps).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  test("a tenant without a host turn keeps its checkpoint; the chunk defers only when none advanced", async () => {
    const deferral = new ProviderTurnDeferred({
      host: "fixture",
      stage: "wait",
      elapsedMs: 0,
      queuedMs: 0,
    });
    const chunk = (stuck: readonly string[]) =>
      Effect.runPromise(
        Effect.either(
          streamUrgiisRun({
            tenants,
            now,
            readPage: (url, tenant) =>
              stuck.includes(tenant.code)
                ? Effect.fail(deferral)
                : page(url, tenant),
            onBatch: () => Effect.void,
          }),
        ),
      );
    const some = await chunk(["alpha"]);
    if (some._tag === "Left" || some.right.cursor.phase === "complete")
      throw new Error("Expected an advanced chunk");
    expect(
      some.right.cursor.active.map((a) => [a.code, a.cursor.requests]),
    ).toEqual([
      ["alpha", 0],
      ["beta", 3],
      ["gamma", 3],
    ]);
    const none = await chunk(["alpha", "beta", "gamma"]);
    expect(none._tag === "Left" && none.left).toBe(deferral);
  });

  test("a page that never ends is a failed read and costs the others nothing", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const chunk = yield* Effect.fork(
          streamUrgiisRun({
            tenants,
            now,
            readPage: (url, tenant) =>
              tenant.code === "alpha" ? Effect.never : page(url, tenant),
            onBatch: () => Effect.void,
          }),
        );
        // Leaves a minute of the Worker's four for saving.
        yield* TestClock.adjust("181 seconds");
        return yield* Fiber.join(chunk);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    if (result.cursor.phase === "complete") throw new Error("Unexpected end");
    const [alpha, beta] = result.cursor.active;
    expect(alpha?.cursor).toMatchObject({
      failedReads: { url: "https://alpha.example.com/", attempts: 1 },
    });
    expect(beta?.cursor.requests).toBe(3);
  });

  test("page limits count from the request's arrival, not from the end of loading", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.adjust("100 seconds");
        const reads: string[] = [];
        const chunk = yield* Effect.fork(
          streamUrgiisRun({
            tenants,
            now,
            // The clock starts at 0: loading took the first 100 seconds.
            requestedAt: 0,
            readPage: (url, tenant) => {
              reads.push(tenant.code);
              return tenant.code === "alpha" ? Effect.never : page(url, tenant);
            },
            onBatch: () => Effect.void,
          }),
        );
        yield* TestClock.adjust("81 seconds");
        return { chunk: yield* Fiber.join(chunk), reads };
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    const { cursor } = result.chunk;
    if (cursor.phase === "complete") throw new Error("Unexpected end");
    // Too late for a second page, and the hung page's failure is kept.
    expect(result.reads.sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(cursor.active.map((a) => a.cursor.requests)).toEqual([1, 1, 1]);
    expect(cursor.active[0]?.cursor).toMatchObject({
      failedReads: { attempts: 1 },
    });
  });

  test("a later page cut off by the chunk goes first in the next one, without counting as failed", async () => {
    const reads: string[] = [];
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const chunk = yield* Effect.fork(
          streamUrgiisRun({
            tenants: tenants.slice(0, 1),
            now,
            readPage: (url, tenant) =>
              reads.push(url) === 2 ? Effect.never : page(url, tenant),
            onBatch: () => Effect.void,
          }),
        );
        yield* TestClock.adjust("210 seconds");
        return yield* Fiber.join(chunk);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    if (result.cursor.phase === "complete") throw new Error("Unexpected end");
    const cursor = result.cursor.active[0]?.cursor;
    expect(reads).toHaveLength(2);
    expect(cursor?.requests).toBe(1);
    expect(cursor).not.toHaveProperty("failedReads");
  });

  test("yards with slow pages read three model pages a chunk too", async () => {
    const slow = { ...fixtureTenant("alpha"), requestTimeoutMs: 120_000 };
    let chunks = 0;
    const result = await crawl({ tenants: [slow], onChunk: () => chunks++ });
    expect(result.reads).toHaveLength(FIXTURE_CENSUS_REQUESTS);
    expect(chunks).toBe(Math.ceil(FIXTURE_CENSUS_REQUESTS / 3));
  });

  test("a page is not started late in a chunk", async () => {
    let reads = 0;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const chunk = yield* Effect.fork(
          streamUrgiisRun({
            tenants: tenants.slice(0, 1),
            now,
            readPage: (url, tenant) =>
              Effect.sleep("50 seconds").pipe(
                Effect.zipRight(Effect.sync(() => void reads++)),
                Effect.zipRight(page(url, tenant)),
              ),
            onBatch: () => Effect.void,
          }),
        );
        yield* TestClock.adjust("200 seconds");
        return yield* Fiber.join(chunk);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(reads).toBe(2);
    expect(result.cursor.requests).toBe(2);
  });
});

describe("pacing", () => {
  test("each tenant waits its own pacing after a response while others read", async () => {
    const paced = tenants.slice(0, 3).map((t) => ({ ...t, pacingMs: 60 }));
    const log: { code: string; start: number; end: number }[] = [];
    await Effect.runPromise(
      streamUrgiisRun({
        tenants: paced,
        now,
        readPage: (url, tenant) =>
          readUrgiisPage(url, tenant, {
            kind: "native",
            document: async (target) => {
              const start = performance.now();
              await Bun.sleep(20);
              log.push({ code: tenant.code, start, end: performance.now() });
              return new Response(fixturePage(target, tenant), {
                headers: { "content-type": "text/html" },
              });
            },
          }),
        onBatch: () => Effect.void,
      }),
    );
    expect(log).toHaveLength(9);
    for (const { code } of paced) {
      const own = log.filter((entry) => entry.code === code);
      expect(own).toHaveLength(3);
      own.slice(1).forEach((entry, i) => {
        expect(entry.start - (own[i]?.end ?? 0)).toBeGreaterThanOrEqual(58);
      });
    }
    const overlaps = log.some((a) =>
      log.some((b) => a.code !== b.code && a.start < b.end && b.start < a.end),
    );
    expect(overlaps).toBe(true);
  });
});

describe("UrgiisRunCursor", () => {
  const crawling = async () => {
    let cursor = UrgiisRunCursor.initial(tenants);
    for (let i = 0; i < 2; i++)
      cursor = (
        await Effect.runPromise(
          streamUrgiisRun({
            tenants,
            startCursor: cursor,
            now,
            readPage: page,
            onBatch: () => Effect.void,
          }),
        )
      ).cursor;
    if (cursor.phase === "complete") throw new Error("Expected a crawl");
    return cursor;
  };

  test("rejects a changed, reordered or foreign checkpoint", async () => {
    const cursor = await crawling();
    const wire = JSON.parse(UrgiisRunCursor.serialize(cursor, tenants));
    const parse = (value: unknown, list = tenants) =>
      UrgiisRunCursor.parse(JSON.parse(JSON.stringify(value)), list);
    expect(parse(wire)).toEqual(cursor);
    expect(() => parse(wire, tenants.slice(1))).toThrow(
      "qualification changed",
    );
    expect(() => parse({ ...wire, requests: wire.requests + 1 })).toThrow(
      "checksum changed",
    );
    const [first, second] = wire.active;
    expect(() =>
      parse({ ...wire, active: [{ ...first, cursor: second.cursor }] }),
    ).toThrow("qualification changed");
    expect(() => parse({ ...wire, active: [first, first] })).toThrow("twice");
    expect(() =>
      parse({ ...wire, active: [{ ...first, code: "epsilon" }] }),
    ).toThrow("out of tenant order");
    expect(() => parse({ ...wire, startedAt: now - 1 })).toThrow(
      "does not belong to this run",
    );
    expect(() => parse({ ...wire, runKind: "incremental" })).toThrow(
      "does not belong to this run",
    );
    for (const key of ["requests", "bytes"])
      expect(() => parse({ ...wire, [key]: 1 })).toThrow(
        "accounting is inconsistent",
      );
    const accepted = (count: number) => ({
      ...wire,
      active: [],
      completed: [{ code: "alpha", accepted: count }],
    });
    const floors = tenants.map((t) => ({ ...t, minimumInventory: 3 }));
    const scope = UrgiisRunCursor.initial(floors).scope;
    expect(() => parse({ ...accepted(2), scope }, floors)).toThrow(
      "qualified floors changed",
    );
    // At the floor only the checksum of this hand-made cursor is wrong.
    expect(() => parse({ ...accepted(3), scope }, floors)).toThrow(
      "checksum changed",
    );
    expect(() =>
      parse({ ...wire, completed: [{ code: "zeta", accepted: 4 }] }),
    ).toThrow("completed tenants");
    expect(() => parse({ ...wire, emitted: 1 })).toThrow(
      "handed over an unfinished tenant",
    );
  });

  test("names only tenants a single chunk finished", async () => {
    const cursor = await crawling();
    const done = [{ code: "alpha", accepted: 4 }];
    const after = UrgiisRunCursor.checkpoint(
      { ...cursor, active: [], completed: done },
      tenants,
    );
    expect(UrgiisRunCursor.finished(cursor, after)).toEqual(done);
    // A restarted workflow replays a checkpoint far ahead of its cursor.
    const replayed = UrgiisRunCursor.checkpoint(
      { ...cursor, active: [], completed: done, requests: 5000 },
      tenants,
    );
    expect(UrgiisRunCursor.finished(cursor, replayed)).toEqual([]);
  });
});

describe("Boat circuit breaker and fail-fast in parallel runs", () => {
  // 2026-12-29 UTC is day 20816 (20816 % 8 === 0 and 20816 % 4 === 0), so Boat
  // daily rotation has offset 0 when tests assert slot-1/slot-2 ordering.
  const boatZeroOffsetNow = Date.UTC(2026, 11, 29);
  const boatTimeout = (url: string): UrgiisError => ({
    tag: "UrgiisError",
    kind: "boat-timeout",
    operation: "request/body " + url,
    message: `URG IIS request/body ${url}: Boat reader read failed: the service answered HTTP 502`,
  });
  const boat403 = (url: string): UrgiisError => ({
    tag: "UrgiisError",
    kind: "blocked",
    operation: "request/body " + url,
    status: 403,
    retryAfterMs: 0,
    message: `URG IIS returned HTTP403 at ${url}; cf-mitigated=challenge`,
  });
  const makeBoatTenant = (code: string): UrgiisTenant => ({
    ...fixtureTenant(code),
    transport: "boat",
    pacingMs: 0,
    requestTimeoutMs: 120_000,
  });
  const htmlResponse = (body: string) =>
    new Response(body, { headers: { "content-type": "text/html" } });
  const challengeResponse = () =>
    new Response("<title>Just a moment...</title>", {
      status: 403,
      headers: {
        "content-type": "text/html",
        "cf-mitigated": "challenge",
      },
    });

  /** Runs `streamUrgiisRun` with real `readUrgiisPage` + wire-serialized cursors. */
  async function runBoatChunks(
    list: readonly UrgiisTenant[],
    makeReader: (chunkIndex: number) => BoatReader,
    runNow = boatZeroOffsetNow,
  ) {
    let cursor = UrgiisRunCursor.initial(list);
    let state: unknown;
    const cars = new Map<string, number>();
    let chunks = 0;
    while (cursor.phase !== "complete" && chunks < 100) {
      chunks++;
      const reader = makeReader(chunks);
      const result = await Effect.runPromise(
        streamUrgiisRun({
          tenants: list,
          startCursor: cursor,
          now: runNow,
          maxPages: 3,
          loadCensus: async () => state,
          readPage: (url, tenant) =>
            readUrgiisPage(
              url,
              tenant,
              tenant.transport === "boat"
                ? { kind: "boat", reader }
                : {
                    kind: "native",
                    document: async (target) =>
                      htmlResponse(fixturePage(target, tenant)),
                  },
            ),
          onBatch: (batch) =>
            Effect.sync(() => {
              for (const v of batch) {
                cars.set(v.locationCode, (cars.get(v.locationCode) ?? 0) + 1);
              }
            }),
        }),
      );
      if (result.status === "failed") {
        throw new Error(result.errors.join("; "));
      }
      if (result.checkpointState) state = result.checkpointState;
      const persisted = UrgiisRunCursor.parse(
        {
          ...result.cursor,
          statePath: result.cursor.stateHash ? "mem-state" : null,
        },
        list,
      );
      cursor = UrgiisRunCursor.fromWire(
        UrgiisRunCursor.serialize(persisted, list),
        list,
      );
    }
    if (cursor.phase !== "complete") {
      throw new Error(`Run did not complete after ${chunks} chunks`);
    }
    return { chunks, cars, cursor };
  }

  test("2 consecutive Boat initial-page failures preserve Boat yards 3-8 without probing them while non-Boat yards finish normally", async () => {
    const directYard = fixtureTenant("direct-yard");
    const proxyYard: UrgiisTenant = {
      ...fixtureTenant("proxy-yard"),
      transport: "proxy",
    };
    const boatYards = Array.from({ length: 8 }, (_, i) =>
      makeBoatTenant(`boat-${i + 1}`),
    );
    const trailingProxy: UrgiisTenant = {
      ...fixtureTenant("trailing-proxy"),
      transport: "proxy",
    };
    const list = [directYard, proxyYard, ...boatYards, trailingProxy];

    const callsByCode = new Map<string, number>();
    const result = await crawl({
      tenants: list,
      now: boatZeroOffsetNow,
      readPage: (url, tenant) => {
        callsByCode.set(tenant.code, (callsByCode.get(tenant.code) ?? 0) + 1);
        if (tenant.code === "boat-1") return Effect.fail(boat403(url));
        if (tenant.code === "boat-2") return Effect.fail(boatTimeout(url));
        if (tenant.transport === "boat") {
          return Effect.die(
            `Boat circuit breaker failed to skip ${tenant.code}`,
          );
        }
        return page(url, tenant);
      },
    });

    expect(callsByCode.get("boat-1")).toBe(1);
    expect(callsByCode.get("boat-2")).toBe(1);
    for (let i = 3; i <= 8; i++) {
      expect(callsByCode.get(`boat-${i}`)).toBeUndefined();
    }
    expect(new Set(result.vehicles.map((v) => v.locationCode))).toEqual(
      new Set(["direct-yard", "proxy-yard", "trailing-proxy"]),
    );
    expect(result.cursor.completed).toEqual([
      { code: "direct-yard", accepted: 4 },
      { code: "proxy-yard", accepted: 4 },
      {
        code: "boat-1",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      {
        code: "boat-2",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      ...Array.from({ length: 6 }, (_, i) => ({
        code: `boat-${i + 3}`,
        blocked: expect.stringContaining(
          "Boat circuit breaker tripped: 2 consecutive Boat tenants (boat-1, boat-2)",
        ),
      })),
      { code: "trailing-proxy", accepted: 4 },
    ]);
  });

  test("a Boat yard that clears its initial page resets the streak so later Boat yards still crawl", async () => {
    const boatYards = Array.from({ length: 4 }, (_, i) =>
      makeBoatTenant(`boat-${i + 1}`),
    );
    const callsByCode = new Map<string, number>();
    const result = await crawl({
      tenants: boatYards,
      now: boatZeroOffsetNow,
      readPage: (url, tenant) => {
        callsByCode.set(tenant.code, (callsByCode.get(tenant.code) ?? 0) + 1);
        if (tenant.code === "boat-1" || tenant.code === "boat-3") {
          return Effect.fail(boat403(url));
        }
        return page(url, tenant);
      },
    });
    expect(callsByCode.get("boat-1")).toBe(1);
    expect(callsByCode.get("boat-3")).toBe(1);
    expect(result.cursor.completed).toEqual([
      {
        code: "boat-1",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      { code: "boat-2", accepted: 4 },
      {
        code: "boat-3",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      { code: "boat-4", accepted: 4 },
    ]);
    expect(new Set(result.vehicles.map((v) => v.locationCode))).toEqual(
      new Set(["boat-2", "boat-4"]),
    );
  });

  test("a hung Boat initial page hits the chunk page deadline once and trips the circuit breaker without multi-chunk retries", async () => {
    const boatYards = Array.from({ length: 4 }, (_, i) =>
      makeBoatTenant(`boat-${i + 1}`),
    );
    const callsByCode = new Map<string, number>();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const chunk = yield* Effect.fork(
          streamUrgiisRun({
            tenants: boatYards,
            now: boatZeroOffsetNow,
            readPage: (_url, tenant) => {
              callsByCode.set(
                tenant.code,
                (callsByCode.get(tenant.code) ?? 0) + 1,
              );
              return Effect.never;
            },
            onBatch: () => Effect.void,
          }),
        );
        yield* TestClock.adjust("181 seconds");
        return yield* Fiber.join(chunk);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(result.status).toBe("complete");
    expect(callsByCode.get("boat-1")).toBe(1);
    expect(callsByCode.get("boat-2")).toBe(1);
    expect(callsByCode.get("boat-3")).toBeUndefined();
    expect(callsByCode.get("boat-4")).toBeUndefined();
    expect(result.cursor.completed).toEqual([
      {
        code: "boat-1",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      {
        code: "boat-2",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      {
        code: "boat-3",
        blocked: expect.stringContaining("Boat circuit breaker tripped:"),
      },
      {
        code: "boat-4",
        blocked: expect.stringContaining("Boat circuit breaker tripped:"),
      },
    ]);
  });

  test("Repro A: closing owner 502 retries cleanly and accepts cars without blocking or incrementing the breaker", async () => {
    const list = [makeBoatTenant("a-only")];
    let ownerReads = 0;
    const out = await runBoatChunks(list, () => ({
      ready: async () => {},
      read: async (url) => {
        const found = list.find((t) => url.startsWith(t.origin + "/"));
        if (!found) throw new Error(`Unknown tenant for ${url}`);
        if (new URL(url).pathname === "/" && ++ownerReads === 2) {
          throw new BoatReaderError(
            "read",
            "the service answered HTTP 502",
            502,
            "browser",
          );
        }
        return htmlResponse(fixturePage(url, found));
      },
    }));
    expect(out.cursor.completed).toEqual([{ code: "a-only", accepted: 4 }]);
    expect(out.cars.get("a-only")).toBe(4);
    expect(ownerReads).toBe(3);
  });

  test("Repro B: Boat API 502 while waking the machine stays retryable so all 8 healthy Boat yards recover with 0 blocked", async () => {
    const list = Array.from({ length: 8 }, (_, i) =>
      makeBoatTenant(`b-${i + 1}`),
    );
    let wakeFailures = 0;
    const out = await runBoatChunks(list, () =>
      boatReader(
        {
          apiKey: "k",
          sandboxId: "s",
          token: "t",
          proxyUrl: "http://u:p@h:1",
        },
        {
          sleep: async () => {},
          fetch: async (input, init) => {
            const u = new URL(input);
            if (u.origin === "https://boat.dev") {
              if (wakeFailures === 0) {
                wakeFailures++;
                return new Response("bad gateway", { status: 502 });
              }
              if (u.pathname.endsWith("/host")) {
                return Response.json({ url: "https://reader.example/?t=1" });
              }
              return Response.json({ sandbox: { state: "ready" } });
            }
            if (u.pathname === "/read") {
              const payload: unknown = JSON.parse(String(init.body));
              const targetUrl =
                typeof payload === "object" &&
                payload !== null &&
                "url" in payload &&
                typeof payload.url === "string"
                  ? payload.url
                  : "";
              const found = list.find((t) =>
                targetUrl.startsWith(t.origin + "/"),
              );
              if (!found) throw new Error(`Unknown tenant for ${targetUrl}`);
              return Response.json({
                status: 200,
                url: targetUrl,
                redirected: false,
                headers: { "content-type": "text/html" },
                body: fixturePage(targetUrl, found),
              });
            }
            return new Response("ok", { headers: { "set-cookie": "a=b" } });
          },
        },
      ),
    );
    expect(wakeFailures).toBe(1);
    expect(out.cursor.completed).toEqual(
      list.map((t) => ({ code: t.code, accepted: 4 })),
    );
    expect(out.cars.size).toBe(8);
  });

  test("Repro C: once yard 1 opens, adjacent challenged yards 2 and 3 do not trip the breaker and yards 4-8 all crawl and accept", async () => {
    const list = Array.from({ length: 8 }, (_, i) =>
      makeBoatTenant(`c-${i + 1}`),
    );
    const out = await runBoatChunks(list, () => ({
      ready: async () => {},
      read: async (url) => {
        const found = list.find((t) => url.startsWith(t.origin + "/"));
        if (!found) throw new Error(`Unknown tenant for ${url}`);
        if (found.code === "c-2" || found.code === "c-3") {
          return challengeResponse();
        }
        return htmlResponse(fixturePage(url, found));
      },
    }));
    expect(out.cursor.completed).toEqual([
      { code: "c-1", accepted: 4 },
      {
        code: "c-2",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      {
        code: "c-3",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      { code: "c-4", accepted: 4 },
      { code: "c-5", accepted: 4 },
      { code: "c-6", accepted: 4 },
      { code: "c-7", accepted: 4 },
      { code: "c-8", accepted: 4 },
    ]);
    expect(out.cars.size).toBe(6);
  });

  test("Repro D: Boat tenant crawl order rotates daily without changing non-Boat order so two permanently challenged yards do not occupy slots 1 and 2 every night", async () => {
    const nonBoatFirst = fixtureTenant("direct-first");
    const nonBoatLast: UrgiisTenant = {
      ...fixtureTenant("proxy-last"),
      transport: "proxy",
    };
    const boats = Array.from({ length: 4 }, (_, i) =>
      makeBoatTenant(`rot-${i + 1}`),
    );
    const list = [nonBoatFirst, ...boats, nonBoatLast];
    const day0 = boatZeroOffsetNow; // 20816 % 4 === 0
    const day1 = day0 + 86_400_000; // 20817 % 4 === 1
    const day2 = day0 + 2 * 86_400_000; // 20818 % 4 === 2

    expect(UrgiisTenant.scheduleOrder(list, day0).map((t) => t.code)).toEqual([
      "direct-first",
      "rot-1",
      "rot-2",
      "rot-3",
      "rot-4",
      "proxy-last",
    ]);
    expect(UrgiisTenant.scheduleOrder(list, day1).map((t) => t.code)).toEqual([
      "direct-first",
      "rot-2",
      "rot-3",
      "rot-4",
      "rot-1",
      "proxy-last",
    ]);
    expect(UrgiisTenant.scheduleOrder(list, day2).map((t) => t.code)).toEqual([
      "direct-first",
      "rot-3",
      "rot-4",
      "rot-1",
      "rot-2",
      "proxy-last",
    ]);

    // When rot-1 and rot-2 are permanently challenged:
    // On day 0 they occupy slots 1 & 2, tripping the breaker.
    // On day 1 rot-3 is in slot 2 and opens, so rot-3 and rot-4 crawl and accept!
    const day1Out = await runBoatChunks(
      boats,
      () => ({
        ready: async () => {},
        read: async (url) => {
          const found = boats.find((t) => url.startsWith(t.origin + "/"));
          if (!found) throw new Error(`Unknown tenant for ${url}`);
          if (found.code === "rot-1" || found.code === "rot-2") {
            return challengeResponse();
          }
          return htmlResponse(fixturePage(url, found));
        },
      }),
      day1,
    );
    expect(day1Out.cursor.completed).toEqual([
      {
        code: "rot-1",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      {
        code: "rot-2",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      { code: "rot-3", accepted: 4 },
      { code: "rot-4", accepted: 4 },
    ]);
    expect(day1Out.cars.get("rot-3")).toBe(4);
    expect(day1Out.cars.get("rot-4")).toBe(4);
  });

  test("Repro E: second-wave Boat yard defers to the next chunk when remaining chunk budget is below requestTimeoutMs + 5s", async () => {
    const boats = Array.from({ length: 4 }, (_, i) =>
      makeBoatTenant(`wave-${i + 1}`),
    );
    const chunk1Calls: string[] = [];
    const chunk1 = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          streamUrgiisRun({
            tenants: boats,
            now: boatZeroOffsetNow,
            maxPages: 1,
            readPage: (url, tenant) =>
              Effect.gen(function* () {
                chunk1Calls.push(tenant.code);
                // Wave 1 takes 65s, leaving 115s < 120s + 5s for wave 2.
                yield* Effect.sleep("65 seconds");
                return fixturePage(url, tenant);
              }),
            onBatch: () => Effect.void,
          }),
        );
        yield* TestClock.adjust("70 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(chunk1.status).toBe("paused");
    expect(chunk1Calls.sort()).toEqual(["wave-1", "wave-2"]);
    expect(chunk1.cursor.completed).toEqual([]);

    // Next fresh chunk has full 180s budget so wave-3 starts cleanly without timing out.
    const chunk2Calls: string[] = [];
    const chunk2 = await Effect.runPromise(
      streamUrgiisRun({
        tenants: boats,
        startCursor: chunk1.cursor,
        now: boatZeroOffsetNow,
        maxPages: 1,
        readPage: (url, tenant) => {
          chunk2Calls.push(tenant.code);
          return page(url, tenant);
        },
        onBatch: () => Effect.void,
      }),
    );
    expect(chunk2Calls).toContain("wave-3");
    expect(chunk2.cursor.completed).toEqual([]);
  });

  test("Repro F: generic 502 browser crash gets 1 bounded chunk retry without tripping both breaker votes on one crash", async () => {
    const boats = Array.from({ length: 4 }, (_, i) =>
      makeBoatTenant(`crash-${i + 1}`),
    );
    // Case 1: Single shared browser crash in chunk 1 recovers in chunk 2 -> all 4 yards accept!
    let chunk1Crashed = new Set<string>();
    const recoveredCalls = new Map<string, number>();
    const recovered = await runBoatChunks(boats, (chunkIndex) => ({
      ready: async () => {},
      read: async (url) => {
        const found = boats.find((t) => url.startsWith(t.origin + "/"));
        if (!found) throw new Error(`Unknown tenant for ${url}`);
        recoveredCalls.set(
          found.code,
          (recoveredCalls.get(found.code) ?? 0) + 1,
        );
        if (chunkIndex === 1 && !chunk1Crashed.has(found.code)) {
          chunk1Crashed.add(found.code);
          throw new BoatReaderError(
            "read",
            "the service answered HTTP 502",
            502,
            "browser",
          );
        }
        return htmlResponse(fixturePage(url, found));
      },
    }));
    expect(recovered.cursor.completed).toEqual(
      boats.map((t) => ({ code: t.code, accepted: 4 })),
    );
    expect(recovered.cars.size).toBe(4);
    // In chunk 1, each of the 2 wave-1 yards made 1 failed request (no in-chunk retries), then recovered.
    expect(chunk1Crashed.size).toBe(2);

    // Case 2: Persistent browser crash across 2 chunks trips breaker after 2 attempts per probed yard (4 total, never 12/24).
    const persistentCalls = new Map<string, number>();
    const persistent = await runBoatChunks(boats, () => ({
      ready: async () => {},
      read: async (url) => {
        const found = boats.find((t) => url.startsWith(t.origin + "/"));
        if (!found) throw new Error(`Unknown tenant for ${url}`);
        persistentCalls.set(
          found.code,
          (persistentCalls.get(found.code) ?? 0) + 1,
        );
        throw new BoatReaderError(
          "read",
          "the service answered HTTP 502",
          502,
          "browser",
        );
      },
    }));
    expect(persistentCalls.get("crash-1")).toBe(2);
    expect(persistentCalls.get("crash-2")).toBe(2);
    expect(persistentCalls.get("crash-3")).toBeUndefined();
    expect(persistentCalls.get("crash-4")).toBeUndefined();
    expect(persistent.cursor.completed).toEqual([
      {
        code: "crash-1",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      {
        code: "crash-2",
        blocked: expect.stringContaining(
          "Boat initial page blocked/timed out:",
        ),
      },
      {
        code: "crash-3",
        blocked: expect.stringContaining("Boat circuit breaker tripped:"),
      },
      {
        code: "crash-4",
        blocked: expect.stringContaining("Boat circuit breaker tripped:"),
      },
    ]);
  });

  test("hanging Boat ready() hitting the 180s chunk limit makes 0 /read calls, blocks 0 yards, and all 8 recover in subsequent chunks", async () => {
    const list = Array.from({ length: 8 }, (_, i) =>
      makeBoatTenant(`wake-hang-${i + 1}`),
    );
    let readyCalls = 0;
    let chunk1ReadCalls = 0;
    let resolveBothReadyStarted: (() => void) | undefined;
    const bothReadyStarted = new Promise<void>((resolve) => {
      resolveBothReadyStarted = resolve;
    });
    const hangingReader: BoatReader = {
      ready: () => {
        readyCalls += 1;
        if (readyCalls === 2) resolveBothReadyStarted?.();
        return new Promise<void>(() => {});
      },
      read: async () => {
        chunk1ReadCalls += 1;
        throw new Error("/read must not run when ready() hangs");
      },
    };

    const chunk1 = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          streamUrgiisRun({
            tenants: list,
            now: boatZeroOffsetNow,
            maxPages: 3,
            readPage: (url, tenant) =>
              readUrgiisPage(url, tenant, {
                kind: "boat",
                reader: hangingReader,
              }),
            onBatch: () => Effect.void,
          }),
        );
        yield* Effect.promise(() => bothReadyStarted);
        yield* TestClock.adjust("181 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );

    expect(chunk1.status).toBe("paused");
    expect(chunk1ReadCalls).toBe(0);
    expect(chunk1.cursor.completed).toEqual([]);
    if (chunk1.cursor.phase === "complete") {
      throw new Error("Expected paused cursor after wake timeout");
    }
    expect(chunk1.cursor.active.map((a) => a.code)).toEqual([
      "wake-hang-1",
      "wake-hang-2",
    ]);

    // Subsequent chunks with a healthy Boat reader recover all 8 yards.
    let cursor = UrgiisRunCursor.fromWire(
      UrgiisRunCursor.serialize(
        UrgiisRunCursor.parse(
          {
            ...chunk1.cursor,
            statePath: chunk1.cursor.stateHash ? "mem-state" : null,
          },
          list,
        ),
        list,
      ),
      list,
    );
    let state: unknown = chunk1.checkpointState;
    const cars = new Map<string, number>();
    let chunks = 1;
    while (cursor.phase !== "complete" && chunks < 100) {
      chunks++;
      const healthyReader: BoatReader = {
        ready: async () => {},
        read: async (url) => {
          const found = list.find((t) => url.startsWith(t.origin + "/"));
          if (!found) throw new Error(`Unknown tenant for ${url}`);
          return htmlResponse(fixturePage(url, found));
        },
      };
      const result = await Effect.runPromise(
        streamUrgiisRun({
          tenants: list,
          startCursor: cursor,
          now: boatZeroOffsetNow,
          maxPages: 3,
          loadCensus: async () => state,
          readPage: (url, tenant) =>
            readUrgiisPage(url, tenant, {
              kind: "boat",
              reader: healthyReader,
            }),
          onBatch: (batch) =>
            Effect.sync(() => {
              for (const v of batch) {
                cars.set(v.locationCode, (cars.get(v.locationCode) ?? 0) + 1);
              }
            }),
        }),
      );
      if (result.status === "failed") {
        throw new Error(result.errors.join("; "));
      }
      if (result.checkpointState) state = result.checkpointState;
      cursor = UrgiisRunCursor.fromWire(
        UrgiisRunCursor.serialize(
          UrgiisRunCursor.parse(
            {
              ...result.cursor,
              statePath: result.cursor.stateHash ? "mem-state" : null,
            },
            list,
          ),
          list,
        ),
        list,
      );
    }
    expect(cursor.phase).toBe("complete");
    expect(cursor.completed).toEqual(
      list.map((t) => ({ code: t.code, accepted: 4 })),
    );
    expect(cars.size).toBe(8);
  });

  test("slow 90s ready() defers opening /read to the next chunk so a healthy 95s open succeeds instead of aborting at 180s", async () => {
    const list = Array.from({ length: 8 }, (_, i) =>
      makeBoatTenant(`slow-wake-${i + 1}`),
    );
    let readyCalls = 0;
    let chunk1ReadCalls = 0;
    let resolveBothReadyStarted: (() => void) | undefined;
    const bothReadyStarted = new Promise<void>((resolve) => {
      resolveBothReadyStarted = resolve;
    });
    let releaseReady: (() => void) | undefined;
    const readyGate = new Promise<void>((resolve) => {
      releaseReady = resolve;
    });
    const slowWakeReader: BoatReader = {
      ready: () => {
        readyCalls += 1;
        if (readyCalls === 2) resolveBothReadyStarted?.();
        return readyGate;
      },
      read: async () => {
        chunk1ReadCalls += 1;
        throw new Error("/read must defer after 90s ready() consumes budget");
      },
    };

    const chunk1Either = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          streamUrgiisRun({
            tenants: list,
            now: boatZeroOffsetNow,
            maxPages: 3,
            readPage: (url, tenant) =>
              readUrgiisPage(url, tenant, {
                kind: "boat",
                reader: slowWakeReader,
              }),
            onBatch: () => Effect.void,
          }).pipe(Effect.either),
        );
        yield* Effect.promise(() => bothReadyStarted);
        yield* TestClock.adjust("90 seconds");
        releaseReady?.();
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );

    expect(chunk1ReadCalls).toBe(0);
    expect(chunk1Either._tag).toBe("Left");
    if (chunk1Either._tag !== "Left") {
      throw new Error("Expected chunk 1 to defer cleanly after 90s wake");
    }
    expect(chunk1Either.left).toBeInstanceOf(ProviderTurnDeferred);
    if (chunk1Either.left instanceof ProviderTurnDeferred) {
      expect(chunk1Either.left.stage).toBe("allowance");
    }

    // Chunk 2 runs on the now-warm machine: ready() is instant, and each 95s opening /read succeeds cleanly!
    let chunk2ReadStarted = 0;
    let resolveBothChunk2Reads: (() => void) | undefined;
    const bothChunk2ReadsStarted = new Promise<void>((resolve) => {
      resolveBothChunk2Reads = resolve;
    });
    let releaseChunk2Reads: (() => void) | undefined;
    const chunk2ReadGate = new Promise<void>((resolve) => {
      releaseChunk2Reads = resolve;
    });
    const warmSlowOpenReader: BoatReader = {
      ready: async () => {},
      read: async (url) => {
        const found = list.find((t) => url.startsWith(t.origin + "/"));
        if (!found) throw new Error(`Unknown tenant for ${url}`);
        chunk2ReadStarted += 1;
        if (chunk2ReadStarted === 2) resolveBothChunk2Reads?.();
        await chunk2ReadGate;
        return htmlResponse(fixturePage(url, found));
      },
    };
    const chunk2 = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          streamUrgiisRun({
            tenants: list,
            now: boatZeroOffsetNow,
            maxPages: 3,
            readPage: (url, tenant) =>
              readUrgiisPage(url, tenant, {
                kind: "boat",
                reader: warmSlowOpenReader,
              }),
            onBatch: () => Effect.void,
          }),
        );
        yield* Effect.promise(() => bothChunk2ReadsStarted);
        yield* TestClock.adjust("95 seconds");
        releaseChunk2Reads?.();
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );

    expect(chunk2.status).toBe("paused");
    expect(chunk2.cursor.completed).toEqual([]);
    if (chunk2.cursor.phase === "complete") {
      throw new Error("Expected paused cursor after chunk 2 opening reads");
    }
    expect(
      chunk2.cursor.active.map((a) => ({
        code: a.code,
        entries: a.cursor.phase === "complete" ? 0 : a.cursor.entries.length,
      })),
    ).toEqual([
      { code: "slow-wake-1", entries: 1 },
      { code: "slow-wake-2", entries: 1 },
    ]);

    // Finish remaining chunks: all 8 yards complete and accept!
    let cursor = UrgiisRunCursor.fromWire(
      UrgiisRunCursor.serialize(
        UrgiisRunCursor.parse(
          {
            ...chunk2.cursor,
            statePath: chunk2.cursor.stateHash ? "mem-state" : null,
          },
          list,
        ),
        list,
      ),
      list,
    );
    let state: unknown = chunk2.checkpointState;
    const cars = new Map<string, number>();
    let chunks = 2;
    while (cursor.phase !== "complete" && chunks < 100) {
      chunks++;
      const fastReader: BoatReader = {
        ready: async () => {},
        read: async (url) => {
          const found = list.find((t) => url.startsWith(t.origin + "/"));
          if (!found) throw new Error(`Unknown tenant for ${url}`);
          return htmlResponse(fixturePage(url, found));
        },
      };
      const result = await Effect.runPromise(
        streamUrgiisRun({
          tenants: list,
          startCursor: cursor,
          now: boatZeroOffsetNow,
          maxPages: 3,
          loadCensus: async () => state,
          readPage: (url, tenant) =>
            readUrgiisPage(url, tenant, { kind: "boat", reader: fastReader }),
          onBatch: (batch) =>
            Effect.sync(() => {
              for (const v of batch) {
                cars.set(v.locationCode, (cars.get(v.locationCode) ?? 0) + 1);
              }
            }),
        }),
      );
      if (result.status === "failed") {
        throw new Error(result.errors.join("; "));
      }
      if (result.checkpointState) state = result.checkpointState;
      cursor = UrgiisRunCursor.fromWire(
        UrgiisRunCursor.serialize(
          UrgiisRunCursor.parse(
            {
              ...result.cursor,
              statePath: result.cursor.stateHash ? "mem-state" : null,
            },
            list,
          ),
          list,
        ),
        list,
      );
    }
    expect(cursor.phase).toBe("complete");
    expect(cursor.completed).toEqual(
      list.map((t) => ({ code: t.code, accepted: 4 })),
    );
    expect(cars.size).toBe(8);
  });

  test("fresh chunk at elapsed === 0 starts Boat tenant even when requestTimeoutMs >= 175_000", async () => {
    const highTimeoutBoat: UrgiisTenant = {
      ...makeBoatTenant("high-timeout"),
      requestTimeoutMs: 180_000,
    };
    let readCalls = 0;
    const result = await Effect.runPromise(
      streamUrgiisRun({
        tenants: [highTimeoutBoat],
        now: boatZeroOffsetNow,
        maxPages: 1,
        readPage: (url, tenant) =>
          readUrgiisPage(url, tenant, {
            kind: "boat",
            reader: {
              ready: async () => {},
              read: async (target) => {
                readCalls += 1;
                return htmlResponse(fixturePage(target, tenant));
              },
            },
          }),
        onBatch: () => Effect.void,
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(readCalls).toBe(1);
    expect(result.status).toBe("paused");
    expect(result.pagesProcessed).toBe(1);
  });

  test("UrgiisTenant.active keeps non-Boat yards separate from Boat yards and respects Kernel (8) and Boat (3) limits", () => {
    const nonBoats = Array.from({ length: 4 }, (_, i) =>
      fixtureTenant(`http-${i + 1}`),
    );
    const boats = Array.from({ length: 8 }, (_, i) =>
      makeBoatTenant(`boat-${i + 1}`),
    );
    const allTenants = [...nonBoats, ...boats];

    expect(
      UrgiisTenant.active(allTenants, [], boatZeroOffsetNow).map((t) => t.code),
    ).toEqual(["http-1", "http-2", "http-3"]);
    // When only one runnable non-Boat yard remains, do not open a billed browser early.
    expect(
      UrgiisTenant.active(
        allTenants,
        ["http-1", "http-2", "http-3"],
        boatZeroOffsetNow,
      ).map((t) => t.code),
    ).toEqual(["http-4"]);
    // Once non-Boat yards finish, default scheduling matches URGIIS_ACTIVE_BOAT_TENANTS.
    expect(
      UrgiisTenant.active(
        allTenants,
        ["http-1", "http-2", "http-3", "http-4"],
        boatZeroOffsetNow,
      ).map((t) => t.code),
    ).toEqual(boats.slice(0, URGIIS_ACTIVE_BOAT_TENANTS).map((t) => t.code));
    // Explicitly verify both Kernel mode (8) and Boat fallback mode (3).
    expect(
      UrgiisTenant.active(
        allTenants,
        ["http-1", "http-2", "http-3", "http-4"],
        boatZeroOffsetNow,
        [],
        urgiisActiveBoatTenants("kernel"),
      ).map((t) => t.code),
    ).toEqual(boats.map((t) => t.code));
    expect(
      UrgiisTenant.active(
        allTenants,
        ["http-1", "http-2", "http-3", "http-4"],
        boatZeroOffsetNow,
        [],
        urgiisActiveBoatTenants("boat"),
      ).map((t) => t.code),
    ).toEqual(["boat-1", "boat-2", "boat-3"]);
  });

  test("cooling-down non-Boat yard does not stall Boat yards; Boat yards advance immediately instead of sleeping", async () => {
    const httpYard = fixtureTenant("http-cool");
    const boat1 = makeBoatTenant("boat-a");
    const boat2 = makeBoatTenant("boat-b");
    const list = [httpYard, boat1, boat2];

    let httpRefusals = 0;
    const readPage = (url: string, tenant: UrgiisTenant) => {
      if (tenant.code === "http-cool") {
        httpRefusals++;
        return Effect.fail(refused(3_600_000));
      }
      return page(url, tenant);
    };

    // Chunk 1: http-cool hits a 1-hour Retry-After. Because Boat yards are
    // runnable now, the chunk must NOT set cursor.retryAt (must not sleep).
    const chunk1 = await Effect.runPromise(
      streamUrgiisRun({
        tenants: list,
        now: boatZeroOffsetNow,
        maxPages: 3,
        readPage,
        onBatch: () => Effect.void,
      }),
    );
    expect(httpRefusals).toBe(1);
    expect(chunk1.cursor.phase).toBe("crawling");
    expect(chunk1.cursor.retryAt).toBeUndefined();

    // Chunk 2 (with http-cool already on its 1-hour Retry-After): both Boat
    // yards advance immediately in the same chunk instead of sleeping.
    let state: unknown = chunk1.checkpointState;
    const chunk2 = await Effect.runPromise(
      streamUrgiisRun({
        tenants: list,
        startCursor: chunk1.cursor,
        censusState: state,
        now: boatZeroOffsetNow,
        maxPages: 3,
        readPage,
        onBatch: () => Effect.void,
      }),
    );
    state = chunk2.checkpointState ?? state;
    expect(httpRefusals).toBe(1);
    expect(chunk2.cursor.phase).toBe("crawling");
    expect(chunk2.cursor.retryAt).toBeUndefined();
    if (chunk2.cursor.phase === "complete") {
      throw new Error("Expected crawling cursor after chunk 2");
    }
    expect(
      chunk2.cursor.active
        .filter((a) => a.code !== "http-cool")
        .map((a) => [a.code, a.cursor.requests]),
    ).toEqual([
      ["boat-a", 3],
      ["boat-b", 3],
    ]);

    // Continue until only the cooling HTTP yard remains: both Boat yards finish
    // before the run finally sets retryAt to wait out http-cool's cooldown.
    let cursor: UrgiisRunCursor = chunk2.cursor;
    for (let step = 0; step < 30 && cursor.retryAt === undefined; step++) {
      const next: UrgiisRunResult = await Effect.runPromise(
        streamUrgiisRun({
          tenants: list,
          startCursor: cursor,
          censusState: state,
          now: boatZeroOffsetNow,
          maxPages: 3,
          readPage,
          onBatch: () => Effect.void,
        }),
      );
      state = next.checkpointState ?? state;
      cursor = next.cursor;
    }
    expect(httpRefusals).toBe(1);
    expect(cursor.completed.map((c) => c.code)).toEqual(["boat-a", "boat-b"]);
    expect(cursor.retryAt).toBe(boatZeroOffsetNow + 3_600_000);
  });

  test("UrgiisRunCursor accepts legacy mixed HTTP+Boat active checkpoints on read and resumes cleanly", async () => {
    const httpYard = fixtureTenant("http-legacy");
    const boat1 = makeBoatTenant("boat-legacy-1");
    const boat2 = makeBoatTenant("boat-legacy-2");
    const list = [httpYard, boat1, boat2];

    const initial = UrgiisRunCursor.initial(list);
    if (initial.phase === "complete") throw new Error("Expected crawling");
    const started = {
      ...initial,
      startedAt: boatZeroOffsetNow,
      asOf: boatZeroOffsetNow,
      runKind: "cold" as const,
    };
    const legacyMixed = UrgiisRunCursor.checkpoint(
      {
        ...started,
        active: [
          {
            code: httpYard.code,
            cursor: UrgiisRunCursor.begin(started, httpYard),
          },
          { code: boat1.code, cursor: UrgiisRunCursor.begin(started, boat1) },
          { code: boat2.code, cursor: UrgiisRunCursor.begin(started, boat2) },
        ],
      },
      list,
    );
    const wire = UrgiisRunCursor.serialize(legacyMixed, list);
    const parsed = UrgiisRunCursor.fromWire(wire, list);
    expect(parsed.phase).toBe("crawling");
    if (parsed.phase !== "crawling") throw new Error("Expected crawling");
    expect(parsed.active.map((a) => a.code)).toEqual([
      "http-legacy",
      "boat-legacy-1",
      "boat-legacy-2",
    ]);

    const resumed = await crawl({
      tenants: list,
      now: boatZeroOffsetNow,
      resume: parsed,
    });
    expect(resumed.cursor.phase).toBe("complete");
    expect(resumed.cursor.completed).toEqual([
      { code: "http-legacy", accepted: 4 },
      { code: "boat-legacy-1", accepted: 4 },
      { code: "boat-legacy-2", accepted: 4 },
    ]);
  });

  test("UrgiisRunCursor accepts 6-yard and 8-yard Boat checkpoints in Boat mode (activeBoatTenants = 3) without discarding progress", async () => {
    const boats = Array.from({ length: 8 }, (_, i) =>
      makeBoatTenant(`rollback-${i + 1}`),
    );
    for (const activeCount of [6, 8]) {
      const initial = UrgiisRunCursor.initial(boats);
      if (initial.phase === "complete") throw new Error("Expected crawling");
      const started = {
        ...initial,
        startedAt: boatZeroOffsetNow,
        asOf: boatZeroOffsetNow,
        runKind: "cold" as const,
      };
      const wideCheckpoint = UrgiisRunCursor.checkpoint(
        {
          ...started,
          active: boats.slice(0, activeCount).map((tenant) => ({
            code: tenant.code,
            cursor: UrgiisRunCursor.begin(started, tenant),
          })),
        },
        boats,
      );
      const wire = UrgiisRunCursor.serialize(wideCheckpoint, boats);
      const parsed = UrgiisRunCursor.fromWire(wire, boats);
      if (parsed.phase !== "crawling") throw new Error("Expected crawling");
      expect(parsed.active).toHaveLength(activeCount);

      // Resume in Boat fallback mode (3 concurrent Boat tenants): only 3 read
      // per chunk, while the remaining active checkpoints stay preserved until
      // all 8 complete.
      const chunkInBoatMode = await Effect.runPromise(
        streamUrgiisRun({
          tenants: boats,
          startCursor: parsed,
          now: boatZeroOffsetNow,
          maxPages: 3,
          activeBoatTenants: urgiisActiveBoatTenants("boat"),
          readPage: page,
          onBatch: () => Effect.void,
        }),
      );
      if (chunkInBoatMode.cursor.phase === "complete") {
        throw new Error("Expected crawling cursor after one chunk");
      }
      const advanced = chunkInBoatMode.cursor.active.filter(
        (a) => a.cursor.requests > 0,
      );
      expect(advanced.length).toBeLessThanOrEqual(3);
      expect(chunkInBoatMode.cursor.active).toHaveLength(activeCount);
    }
  });

  describe("a challenged yard that missed a night", () => {
    const DAY = 86_400_000;
    /** Three nights. `missed` yards are refused on the second, so on the
     * third they are 48 hours old and the others 24. */
    async function thirdNight(
      boats: readonly UrgiisTenant[],
      missed: readonly string[],
      options: {
        refuse?: readonly string[];
        tenants?: readonly UrgiisTenant[];
      } = {},
    ) {
      const store = IngestionSnapshotStore.memory();
      const list = options.tenants ?? boats;
      const night = (
        day: number,
        refuse: readonly string[],
        previous?: unknown,
        onChunk?: Parameters<typeof crawlFixtures>[0]["onChunk"],
      ) =>
        crawlFixtures({
          tenants: list,
          store,
          now: boatZeroOffsetNow + day * DAY,
          previous,
          onChunk,
          readPage: (url, tenant) =>
            refuse.includes(tenant.code)
              ? Effect.fail(boat403(url))
              : page(url, tenant),
        });
      const first = await night(0, []);
      const second = await night(1, missed, first.cursor);
      const before: UrgiisRunCursor[] = [];
      const active: string[][] = [];
      const third = await night(
        2,
        options.refuse ?? [],
        second.cursor,
        (chunk, from) => {
          before.push(from);
          active.push(activeCodes(chunk.cursor));
        },
      );
      const hosts = third.reads.map((url) => new URL(url).host.split(".")[0]);
      return { store, second, third, before, active, hosts };
    }
    const four = ["fresh-1", "fresh-2", "united", "fresh-3"].map(
      makeBoatTenant,
    );

    test("is read before the others open, which then run side by side", async () => {
      const list = [fixtureTenant("http-1"), ...four];
      const { third, hosts, active } = await thirdNight(four, ["united"], {
        tenants: list,
      });
      const boats = hosts.filter((host) => host !== "http-1");
      const reads = boats.filter((host) => host === "united").length;
      expect(reads).toBeGreaterThan(0);
      expect(new Set(boats.slice(0, reads))).toEqual(new Set(["united"]));
      expect(
        active.some((codes) =>
          ["fresh-1", "fresh-2", "fresh-3"].every((c) => codes.includes(c)),
        ),
      ).toBe(true);
      expect(third.cursor.completed).toEqual(
        list.map(({ code }) => ({ code, accepted: 4 })),
      );
    });

    test("changes nothing when no yard missed a night", async () => {
      const { active } = await thirdNight(four, []);
      expect(new Set(active[0])).toEqual(new Set(four.map((t) => t.code)));
    });

    test("does not stop the others when two such yards never open", async () => {
      const boats = [1, 2, 3, 4, 5, 6].map((i) => makeBoatTenant(`yard-${i}`));
      const stuck = ["yard-1", "yard-2"];
      const { third } = await thirdNight(boats, stuck, { refuse: stuck });
      expect(
        third.cursor.completed.flatMap((c) => ("accepted" in c ? c.code : [])),
      ).toEqual(["yard-3", "yard-4", "yard-5", "yard-6"]);
      // With every yard refused, two of the others are tried, then no more.
      const down = await thirdNight(boats, stuck, {
        refuse: boats.map((t) => t.code),
      });
      expect(new Set(down.hosts).size).toBe(4);
      expect(down.third.vehicles).toEqual([]);
    });

    test("does not hold the others back while it cools down", async () => {
      const { store, second } = await thirdNight(four, ["united"]);
      const chunk = (startCursor?: UrgiisRunCursor, censusState?: unknown) =>
        Effect.runPromise(
          streamUrgiisRun({
            tenants: four,
            startCursor,
            previousCursor: second.cursor,
            censusState,
            loadCensus: async (path) =>
              (await store.load(path)).checkpointState,
            now: boatZeroOffsetNow + 2 * DAY,
            maxPages: 3,
            readPage: (url, tenant) =>
              tenant.code === "united"
                ? Effect.fail(refused(3_600_000))
                : page(url, tenant),
            onBatch: () => Effect.void,
          }),
        );
      const first = await chunk();
      expect(activeCodes(first.cursor)).toEqual(["united"]);
      expect(first.cursor.retryAt).toBeUndefined();
      const next = await chunk(first.cursor, first.checkpointState);
      expect(new Set(activeCodes(next.cursor))).toEqual(
        new Set(four.map((t) => t.code)),
      );
    });

    test("continues a checkpoint saved with every yard already started", async () => {
      const { store, third, before } = await thirdNight(four, ["united"]);
      const started = before.find((c) => activeCodes(c).includes("united"));
      if (started?.phase !== "crawling") throw new Error("Expected a crawl");
      const saved = UrgiisRunCursor.checkpoint(
        {
          ...started,
          active: four.map((tenant) => ({
            code: tenant.code,
            cursor: UrgiisRunCursor.begin(started, tenant),
          })),
        },
        four,
      );
      expect(saved.scope).toBe(started.scope);
      const active: string[][] = [];
      const resumed = await crawlFixtures({
        tenants: four,
        store,
        now: boatZeroOffsetNow + 2 * DAY,
        resume: UrgiisRunCursor.fromWire(
          UrgiisRunCursor.serialize(saved, four),
          four,
        ),
        onChunk: (chunk) => active.push(activeCodes(chunk.cursor)),
      });
      expect(new URL(resumed.reads[0] ?? "").host).toStartWith("united.");
      expect(active[0]).toHaveLength(4);
      expect(resumed.cursor.completed).toEqual(third.cursor.completed);
    });

    test("is one last accepted over 36 hours before the run, oldest first", () => {
      const start = boatZeroOffsetNow;
      const hours = (n: number) => start - n * 3_600_000;
      const stale = (ages: Record<string, number>) =>
        UrgiisTenant.staleBoats(
          [fixtureTenant("http-1"), ...four],
          new Map(Object.entries(ages).map(([code, n]) => [code, hours(n)])),
          start,
        ).map((t) => t.code);
      expect(
        stale({ "fresh-1": 36, "fresh-2": 37, united: 72, "fresh-3": 24 }),
      ).toEqual(["united", "fresh-2"]);
      expect(stale({ "fresh-1": 24, "fresh-2": 24, united: 72 })).toEqual([
        "fresh-3",
        "united",
      ]);
      // All of them missed a night: the daily rotation decides, as before.
      expect(stale({})).toEqual([]);
    });
  });

  test("Boat reader skips duplicate trailing client pacing sleep after each page", async () => {
    const boatTenant: UrgiisTenant = {
      ...makeBoatTenant("paced-boat"),
      pacingMs: 8_000,
    };
    const seenPacing: number[] = [];
    const startedAt = Date.now();
    const html = await Effect.runPromise(
      readUrgiisPage(boatTenant.origin + "/", boatTenant, {
        kind: "boat",
        reader: {
          ready: async () => {},
          read: async (url, _landing, init) => {
            seenPacing.push(init.pacingMs);
            return htmlResponse(fixturePage(url, boatTenant));
          },
        },
      }),
    );
    expect(html).toContain(boatTenant.urgid);
    expect(seenPacing).toEqual([8_000]);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  test.each([2_200, 8_000])(
    "hung second page with %i ms pacing finalizer returns a clean paused checkpoint instead of tripping the 180 s outer chunk deadline",
    async (pacingMs) => {
      const tenant: UrgiisTenant = { ...fixtureTenant("paced-hung-2"), pacingMs };
      let calls = 0;
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            streamUrgiisRun({
              tenants: [tenant],
              now: 1_700_000_000_000,
              maxPages: 3,
              readPage: (url, current) => {
                calls += 1;
                if (calls === 1) {
                  return Effect.succeed(fixturePage(url, current)).pipe(
                    Effect.ensuring(Effect.sleep(`${pacingMs} millis`)),
                  );
                }
                return Effect.never.pipe(
                  Effect.ensuring(Effect.sleep(`${pacingMs} millis`)),
                );
              },
              onBatch: () => Effect.void,
            }),
          );
          for (let step = 0; step < 190; step += 1) {
            yield* TestClock.adjust("1 second");
          }
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(calls).toBe(2);
      expect(result.status).toBe("paused");
      expect(result.pagesProcessed).toBe(1);
      expect(result.errors).toEqual([]);
    },
  );

  test.each([2_200, 8_000])(
    "hung first page with %i ms pacing finalizer records the failed read and preserves sibling yard progress instead of tripping the 180 s outer chunk deadline",
    async (pacingMs) => {
      const healthy: UrgiisTenant = {
        ...fixtureTenant("paced-healthy"),
        pacingMs,
      };
      const hung: UrgiisTenant = { ...fixtureTenant("paced-hung-1"), pacingMs };
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            streamUrgiisRun({
              tenants: [healthy, hung],
              now: 1_700_000_000_000,
              maxPages: 1,
              readPage: (url, current) =>
                current.code === hung.code
                  ? Effect.never.pipe(
                      Effect.ensuring(Effect.sleep(`${pacingMs} millis`)),
                    )
                  : Effect.succeed(fixturePage(url, current)).pipe(
                      Effect.ensuring(Effect.sleep(`${pacingMs} millis`)),
                    ),
              onBatch: () => Effect.void,
            }),
          );
          for (let step = 0; step < 190; step += 1) {
            yield* TestClock.adjust("1 second");
          }
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(result.status).toBe("paused");
      expect(result.pagesProcessed).toBeGreaterThanOrEqual(1);
      expect(result.cursor.phase).not.toBe("complete");
      if (result.cursor.phase === "complete") {
        throw new Error("Expected paused run cursor");
      }
      const healthyActive = result.cursor.active.find(
        (entry) => entry.code === healthy.code,
      );
      expect(healthyActive).toBeDefined();
      const hungActive = result.cursor.active.find(
        (entry) => entry.code === hung.code,
      );
      expect(hungActive).toBeDefined();
      if (!hungActive || hungActive.cursor.phase === "complete") {
        throw new Error("Expected active non-complete cursor for hung tenant");
      }
      expect(hungActive.cursor.failedReads?.attempts).toBe(1);
    },
  );
});
