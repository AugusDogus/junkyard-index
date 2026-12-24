import { describe, expect, test } from "bun:test";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { ProviderTurnDeferred } from "./provider-chunk-clock";
import { readUrgiisPage, type UrgiisError } from "./urgiis-client";
import { UrgiisCursor, URGIIS_MAX_REQUESTS } from "./urgiis-cursor";
import { streamUrgiisRun } from "./urgiis-run";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
import type { UrgiisTenant } from "./urgiis-tenant";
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
    const checkpoints: { cursor: UrgiisRunCursor; reads: number }[] = [];
    const store = IngestionSnapshotStore.memory();
    let reads = 0;
    const whole = await crawl({
      store,
      readPage: (url, tenant) => {
        reads++;
        return page(url, tenant);
      },
      onChunk: (_, before) => checkpoints.push({ cursor: before, reads }),
    });
    const middle = checkpoints.filter(
      ({ cursor }) => activeCodes(cursor).length === 3,
    );
    expect(middle.length).toBeGreaterThan(2);
    // `before` cursors were already through the wire. Resume from each.
    for (const { cursor } of middle) {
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
