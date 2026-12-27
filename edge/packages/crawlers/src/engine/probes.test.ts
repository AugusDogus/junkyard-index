import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { EngineLimits } from "./limits.ts";
import { EngineProgress, createInMemoryPartStore } from "./progress.ts";
import {
  VehicleResult,
  type CensusVehicle,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import {
  EngineTransport,
  TransportFailure,
  createChunkTransportSession,
  type TransportAdapter,
} from "./transport.ts";

function makeYard(code: string, initialMinimumCount = 1): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "Probe Op",
    address: "100 Main St",
    city: "Austin",
    state: "TX",
    stateName: "Texas",
    postalCode: "78701",
    lat: 30.2672,
    lng: -97.7431,
    websiteUrl: `https://probe.test/${code}`,
    phone: "555-0100",
    email: null,
    service: { kind: "self_service" },
    initialMinimumCount,
  };
}

function makeVehicle(
  vin: string,
  yard: YardDefinition,
  overrides?: Partial<CensusVehicle>,
): CensusVehicle {
  return {
    source: "pickers",
    vin,
    year: 2019,
    make: "HONDA",
    model: "CIVIC",
    color: "BLUE",
    stockNumber: `STK-${vin.slice(-5)}`,
    imageUrl: null,
    availableDate: "2026-12-20",
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat ?? 0,
    lng: yard.lng ?? 0,
    section: null,
    row: "1",
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
    ...overrides,
  };
}

function okAdapter(body = "{}"): TransportAdapter {
  return {
    kind: "http",
    name: "ok",
    send: (req) =>
      Effect.succeed({
        status: 200,
        finalUrl: req.url,
        headers: { "content-type": "application/json" },
        body,
        bytes: Buffer.byteLength(body, "utf8"),
      }),
  };
}

describe("Second-review 11 probes (failing-first red-green)", () => {
  test("Probe 1: roster-confirmed cars survive a full second read (Rule A)", async () => {
    const yard = makeYard("pickers-a", 1);
    const store = createInMemoryPartStore();
    const priorCar = makeVehicle("1HGCM82633A100099", yard, { stockNumber: "STK0099" });

    const def: SourceDefinition<{ readonly vin: string; readonly stock: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://probe.test", platform: "vinplus", transport: "http" },
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://probe.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: [
          {
            yardCode: yard.code,
            identityKey: "STK0001",
            row: { vin: "1HGCM82633A100001", stock: "STK0001" },
          },
          {
            yardCode: yard.code,
            identityKey: "STK0002",
            row: { vin: "1HGCM82633A100002", stock: "STK0002" },
          },
        ],
        enrichmentDiscrepancies: [
          {
            yardCode: yard.code,
            stockNumber: "STK0099",
            vin: null,
            year: 2019,
            make: "HONDA",
            model: "CIVIC",
            kind: "roster-only",
            detail: "On native roster, missing from VinPlus API",
          },
        ],
      }),
      toVehicle: (row, y) =>
        VehicleResult.accepted(makeVehicle(row.vin, y, { stockNumber: row.stock })),
    };

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: "probe-1",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([[yard.code, 3]]),
          priorVehiclesByYard: new Map([[yard.code, [priorCar]]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res)) {
      const published: string[] = [];

      for (const ref of res.vehicleParts) {
        for (const e of await Effect.runPromise(EngineProgress.readVehiclePart(store, ref))) {
          published.push(e.vehicle.vin);
        }
      }

      expect(published.sort()).toEqual([
        "1HGCM82633A100001",
        "1HGCM82633A100002",
        "1HGCM82633A100099",
      ]);
    }
  });

  test("Probe 2: slice 404 on closing carries opening cars into final Published list (Rule A)", async () => {
    const yard = makeYard("yard-a", 1);
    const store = createInMemoryPartStore();
    let p2Reads = 0;

    const def: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "northwest",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://probe.test", platform: "test", transport: "http" },
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      start: () => ({
        pages: [
          {
            key: "s1",
            kind: "listing",
            url: "https://probe.test/s1",
            expectedMime: "application/json",
            yardCode: yard.code,
            slice: { key: "honda", make: "HONDA", model: "CIVIC", advertisedCount: 10 },
          },
          {
            key: "s2",
            kind: "listing",
            url: "https://probe.test/s2",
            expectedMime: "application/json",
            yardCode: yard.code,
            slice: { key: "ford", make: "FORD", model: "FOCUS", advertisedCount: 2 },
          },
        ],
        initialState: undefined,
      }),
      read: (page) =>
        page.url.endsWith("/s1")
          ? {
              cars: Array.from({ length: 10 }, (_, idx) => ({
                yardCode: yard.code,
                identityKey: `1HGCM82633A2000${String(idx).padStart(2, "0")}`,
                row: { vin: `1HGCM82633A2000${String(idx).padStart(2, "0")}` },
              })),
            }
          : {
              cars: [
                {
                  yardCode: yard.code,
                  identityKey: "1FAHP3F20GL200001",
                  row: { vin: "1FAHP3F20GL200001" },
                },
                {
                  yardCode: yard.code,
                  identityKey: "1FAHP3F20GL200002",
                  row: { vin: "1FAHP3F20GL200002" },
                },
              ],
            },
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const adapter: TransportAdapter = {
      kind: "http",
      name: "closing-404",
      send: (req) => {
        if (req.url.endsWith("/s2")) {
          p2Reads += 1;

          if (p2Reads === 2) {
            return Effect.succeed({
              status: 404,
              finalUrl: req.url,
              headers: { "content-type": "application/json" },
              body: "{}",
              bytes: 2,
            });
          }
        }

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body: "{}",
          bytes: 2,
        });
      },
    };

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: "probe-2",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", adapter]]) },
        priorState: { priorCountsByYard: new Map([[yard.code, 12]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res)) {
      const published: string[] = [];

      for (const ref of res.vehicleParts) {
        for (const e of await Effect.runPromise(EngineProgress.readVehiclePart(store, ref))) {
          published.push(e.vehicle.vin);
        }
      }

      // All 12 cars (10 closing + 2 carried from closing-failed slice s2) are published!
      expect(published).toHaveLength(12);
    }
  });

  test("Probe 3: hitting our 180s chunk wall budget returns ChunkWallBudgetExceeded (not Timeout blaming the yard)", async () => {
    const limits = await Effect.runPromise(EngineLimits.resolve(undefined, "shared-central"));
    const start = 1_000_000;
    let nowMs = start + 179_950; // only 50ms left in our 180s chunk wall budget

    const slowAdapter: TransportAdapter = {
      kind: "http",
      name: "slow-wall-budget",
      send: (req) =>
        Effect.tryPromise({
          try: () =>
            new Promise<never>((_resolve, reject) => {
              req.signal.addEventListener("abort", () => {
                nowMs = start + 180_010;
                reject(
                  TransportFailure.Timeout({
                    timeoutMs: req.timeoutMs,
                    url: req.url,
                    detail: "Aborted at 50ms remaining chunk budget",
                  }),
                );
              });
            }),
          catch: (cause) =>
            TransportFailure.$is("Timeout")(cause)
              ? cause
              : TransportFailure.NetworkError({ url: req.url, detail: String(cause) }),
        }),
    };

    const res = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site: {
            baseUrl: "https://probe.test",
            platform: "test",
            sharedOriginGroup: "shared-central",
            transport: "http",
          },
          page: {
            key: "p1",
            kind: "listing",
            url: "https://probe.test/p1",
            expectedMime: "application/json",
          },
          limits,
          transports: { adapters: new Map([["http", slowAdapter]]) },
          session: createChunkTransportSession(start),
          now: () => nowMs,
          sleep: () => Effect.void,
        }),
      ),
    );

    expect(Result.isFailure(res)).toBe(true);

    if (Result.isFailure(res)) {
      expect(TransportFailure.$is("ChunkWallBudgetExceeded")(res.failure)).toBe(true);
    }
  });

  test("Probe 4 & 5: throwing toVehicle, blank identityKey/stock never kill source; duplicate unreadable slice is deduped", async () => {
    const yard = makeYard("yard-a", 1);
    const store = createInMemoryPartStore();

    const def: SourceDefinition<{ readonly vin: string; readonly crash?: boolean }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://probe.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "Probe 4 & 5 test." },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://probe.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
            slice: { key: "honda", make: "HONDA", model: "CIVIC", advertisedCount: 1 },
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: [
          {
            yardCode: yard.code,
            identityKey: "1HGCM82633A400001",
            row: { vin: "1HGCM82633A400001" },
          },
          {
            yardCode: yard.code,
            identityKey: "1HGCM82633A400002",
            row: { vin: "1HGCM82633A400002" },
          },
          {
            yardCode: yard.code,
            identityKey: "1HGCM82633A400003",
            row: { vin: "1HGCM82633A400003" },
          },
          ...Array.from({ length: 8 }, (_, idx) => ({
            yardCode: yard.code,
            identityKey: `1HGCM82633A40001${idx}`,
            row: { vin: `1HGCM82633A40001${idx}` },
          })),
          {
            yardCode: yard.code,
            identityKey: "1HGCM82633A400005",
            row: { vin: "1HGCM82633A400005", crash: true },
          },
          {
            yardCode: yard.code,
            identityKey: "   ",
            row: { vin: "1HGCM82633A400006" },
          },
        ],
        unreadable: {
          yardCode: yard.code,
          sliceKey: "honda",
          make: "HONDA",
          model: "CIVIC",
          reason: "Partial",
          advertisedCount: 1,
        },
        // Duplicate slice reported on second page would not double-count
        next: [
          {
            key: "p2",
            kind: "listing",
            url: "https://probe.test/p2",
            expectedMime: "application/json",
            yardCode: yard.code,
            slice: { key: "honda", make: "HONDA", model: "CIVIC", advertisedCount: 1 },
          },
        ],
      }),
      toVehicle: (row, y) => {
        if (row.crash) throw new Error("boom in toVehicle");

        return VehicleResult.accepted(makeVehicle(row.vin, y));
      },
    };

    const priorHonda = makeVehicle("1HGCM82633A400099", yard, { make: "HONDA", model: "CIVIC" });

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: "probe-4-5",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([[yard.code, 11]]),
          priorVehiclesByYard: new Map([[yard.code, [priorHonda]]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res)) {
      const outcome = res.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        // Deduped slice (1 kept out of 5 = 20% <= 30%), NOT 2 kept (40% > 30%)!
        expect(outcome.preservedSlices).toHaveLength(1);
        expect(outcome.keptVehicles).toHaveLength(1);
      }
    }
  });

  test("Probe 6: prior matching by (make, model), shortfall/missing advertisedCount holds yard, and slice/page/directory totals enforced", async () => {
    const yardA = makeYard("yard-a", 1);
    const yardB = makeYard("yard-b", 1);
    const yardC = makeYard("yard-c", 1);

    // 6a: unreadable slice matches prior by (make, model) when priorVehiclesByYardSlice is absent;
    // shortfall (matched 1 < advertised 3) holds yard-b; page claimedTotal mismatch holds yard-c.
    const def: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "northwest",
      yards: { kind: "static", yards: [yardA, yardB, yardC] },
      site: { baseUrl: "https://probe.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "Probe 6 test." },
      start: () => ({
        pages: [
          {
            key: "pa",
            kind: "listing",
            url: "https://probe.test/a",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
          {
            key: "pb",
            kind: "listing",
            url: "https://probe.test/b",
            expectedMime: "application/json",
            yardCode: yardB.code,
          },
          {
            key: "pc",
            kind: "listing",
            url: "https://probe.test/c",
            expectedMime: "application/json",
            yardCode: yardC.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page) => {
        if (page.yardCode === yardA.code) {
          return {
            cars: Array.from({ length: 10 }, (_, idx) => ({
              yardCode: yardA.code,
              identityKey: `1HGCM82633A6000${String(idx).padStart(2, "0")}`,
              row: { vin: `1HGCM82633A6000${String(idx).padStart(2, "0")}` },
            })),
            unreadable: {
              yardCode: yardA.code,
              sliceKey: "different-slug-key",
              make: "TOYOTA",
              model: "CAMRY",
              reason: "Slice timed out",
              advertisedCount: 1,
            },
          };
        }

        if (page.yardCode === yardB.code) {
          return {
            cars: Array.from({ length: 10 }, (_, idx) => ({
              yardCode: yardB.code,
              identityKey: `1FAHP3F20GL6000${String(idx).padStart(2, "0")}`,
              row: { vin: `1FAHP3F20GL6000${String(idx).padStart(2, "0")}` },
            })),
            unreadable: {
              yardCode: yardB.code,
              sliceKey: "toyota-camry",
              make: "TOYOTA",
              model: "CAMRY",
              reason: "Shortfall slice",
              advertisedCount: 3, // only 1 prior exists -> shortfall must hold yardB!
            },
          };
        }

        return {
          cars: [
            {
              yardCode: yardC.code,
              identityKey: "1N4AL3AP8DC600001",
              row: { vin: "1N4AL3AP8DC600001" },
            },
          ],
          claimedTotal: { scope: "page", count: 50 }, // page total mismatch must hold yardC!
        };
      },
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const priorCamryA = makeVehicle("4T1BF1FK5EU600099", yardA, {
      make: "TOYOTA",
      model: "CAMRY",
    });

    const priorCamryB = makeVehicle("4T1BF1FK5EU600088", yardB, {
      make: "TOYOTA",
      model: "CAMRY",
    });

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: "probe-6",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([
            [yardA.code, 11],
            [yardB.code, 13],
            [yardC.code, 50],
          ]),
          // Notice: only priorVehiclesByYard is populated, NOT priorVehiclesByYardSlice!
          priorVehiclesByYard: new Map([
            [yardA.code, [priorCamryA]],
            [yardB.code, [priorCamryB]],
          ]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res)) {
      const outA = res.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o)
          ? o.yard.code === yardA.code
          : o.code === yardA.code,
      );

      const outB = res.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o)
          ? o.yard.code === yardB.code
          : o.code === yardB.code,
      );

      const outC = res.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o)
          ? o.yard.code === yardC.code
          : o.code === yardC.code,
      );

      expect(outA !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outA)).toBe(true);

      if (outA !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outA)) {
        expect(outA.keptVehicles.map((k) => k.vin)).toEqual(["4T1BF1FK5EU600099"]);
      }

      expect(outB !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outB)).toBe(true);
      expect(outC !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outC)).toBe(true);
    }
  });
});
