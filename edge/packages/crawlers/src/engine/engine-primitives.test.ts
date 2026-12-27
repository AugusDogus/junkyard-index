import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { EngineLimits } from "./limits.ts";
import { EngineProgress, createInMemoryPartStore } from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  PageBody,
  VehicleResult,
  YardService,
  documentedOverride,
  rosterEnrichmentAgreed,
  rosterEnrichmentConflict,
  type CensusVehicle,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { CRAWLER_REGISTRY } from "./registry.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import type { TransportAdapter, TransportRegistry } from "./transport.ts";

function makeYard(code: string, initialMinimumCount = 1): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "Test Operator",
    address: "100 Main St",
    city: "Joliet",
    state: "IL",
    stateName: "Illinois",
    postalCode: "60431",
    lat: 41.525,
    lng: -88.0817,
    websiteUrl: "https://example.test/inventory",
    phone: "555-0100",
    email: null,
    service: { kind: "self_service" },
    initialMinimumCount,
  };
}

function makeVehicle(
  vin: string,
  yard: YardDefinition,
  stockNumber: string,
  overrides?: Partial<CensusVehicle>,
): CensusVehicle {
  return {
    source: "joliet",
    vin,
    year: 2017,
    make: "FORD",
    model: "FOCUS",
    color: "RED",
    stockNumber,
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
    row: "3",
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

function jsonAdapter(): TransportAdapter {
  return {
    kind: "http",
    name: "mock-json",
    send: (req) =>
      Effect.succeed({
        status: 200,
        finalUrl: req.url,
        headers: { "content-type": "application/json" },
        body: "{}",
        bytes: 2,
      }),
  };
}

describe("Engine limits, registry, and YardService reuse", () => {
  test("enforces 24h default lifetime, allows 72h URG override with reason, rejects bad overrides", async () => {
    const defaults = await Effect.runPromise(EngineLimits.resolve());
    expect(defaults.censusLifetimeMs).toBe(24 * 60 * 60 * 1_000);
    expect(defaults.cursorWarnBytes).toBe(512 * 1024);
    expect(defaults.cursorSoftLimitBytes).toBe(1_048_576);
    expect(defaults.maxRetries).toBe(2);

    const urgFull = await Effect.runPromise(
      EngineLimits.resolve(
        {
          censusLifetimeMs: documentedOverride(
            72 * 60 * 60 * 1_000,
            "URG IIS full sweep spans 13 tenants at 3.5s spacing.",
          ),
        },
        "urg-shared-alb",
      ),
    );

    expect(urgFull.censusLifetimeMs).toBe(72 * 60 * 60 * 1_000);
    expect(urgFull.maxRetries).toBe(0);
    expect(urgFull.retryAfterDeferCapMs).toBe(15 * 60 * 1_000);

    const shortReasonExit = await Effect.runPromiseExit(
      EngineLimits.resolve({ requestTimeoutMs: documentedOverride(45_000, "slow") }),
    );

    expect(shortReasonExit._tag).toBe("Failure");

    const outOfBoundsExit = await Effect.runPromiseExit(
      EngineLimits.resolve({
        censusLifetimeMs: documentedOverride(
          100 * 60 * 60 * 1_000,
          "Way too long beyond 72 hour ceiling.",
        ),
      }),
    );

    expect(outOfBoundsExit._tag).toBe("Failure");
  });

  test("derives container routing from SiteConfig, reuses YardService, keeps default registry legacy", () => {
    expect(
      EngineLimits.requiresContainer({
        baseUrl: "https://example.test",
        platform: "simple",
        transport: "http",
      }),
    ).toBe(false);

    expect(
      EngineLimits.requiresContainer({
        baseUrl: "https://strickerauto.test",
        platform: "hollander",
        transport: "http",
        limits: {
          maxBodyBytes: documentedOverride(
            50 * 1024 * 1024,
            "Stricker Auto serves a single 50 MiB HTML roster.",
          ),
        },
      }),
    ).toBe(true);

    expect(YardService.resolve("pickers", "pickers-texarkana")).toEqual({ kind: "self_service" });
    expect(YardService.label({ kind: "both" })).toBe("Self & full service");
    expect(Object.values(CRAWLER_REGISTRY).filter((mode) => mode === "engine")).toEqual([]);
    expect(CRAWLER_REGISTRY.pickers).toBe("legacy");
  });
});

describe("Asymmetric authoritative-roster + enrichment-list join & keptVehicles contract (#8)", () => {
  test("joliet case: ~1,359 confirmed seen today, 45 waiting for VIN (~3.2%), 43 API-only dropped, 1 conflict emitted in keptVehicles (NOT in vehicleParts)", async () => {
    const yard = makeYard("joliet-il", 464);

    const priorVehicles = Array.from({ length: 1_403 }, (_, idx) =>
      makeVehicle(`1FAHP3F20GL${String(100000 + idx)}`, yard, `STK${String(idx).padStart(6, "0")}`),
    );

    interface JoinedRow {
      readonly vin: string;
      readonly stock: string;
    }

    const definition: SourceDefinition<JoinedRow, undefined> = {
      source: "joliet",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://joliet.test", platform: "vinplus", transport: "http" },
      pagination: { kind: "none", reason: "Authoritative-roster + enrichment join test." },
      start: () => ({
        pages: [
          {
            key: "joliet-join",
            kind: "listing",
            url: "https://joliet.test/join",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => {
        const authoritativeRoster = [
          ...priorVehicles.slice(0, 1_340).map((vehicle) => ({
            stockNumber: vehicle.stockNumber ?? "",
            year: vehicle.year,
            make: vehicle.make,
            model: vehicle.model,
            row: { stock: vehicle.stockNumber ?? "", year: vehicle.year },
          })),
          ...priorVehicles.slice(1_340, 1_359).map((vehicle) => ({
            stockNumber: vehicle.stockNumber ?? "",
            year: vehicle.year,
            make: vehicle.make,
            model: vehicle.model,
            row: { stock: vehicle.stockNumber ?? "", year: vehicle.year },
          })),
          {
            stockNumber: "STK001359",
            year: 2017,
            make: "FORD",
            model: "FOCUS",
            row: { stock: "STK001359", year: 2017 },
          },
          ...Array.from({ length: 45 }, (_, idx) => ({
            stockNumber: `STK99${String(idx).padStart(4, "0")}`,
            year: 2021,
            make: "TOYOTA",
            model: "CAMRY",
            row: { stock: `STK99${String(idx).padStart(4, "0")}`, year: 2021 },
          })),
        ];

        const enrichmentList = [
          ...priorVehicles.slice(0, 1_340).map((vehicle) => ({
            stockNumber: vehicle.stockNumber ?? "",
            vin: vehicle.vin,
            year: vehicle.year,
            make: vehicle.make,
            model: vehicle.model,
            enrichment: { vin: vehicle.vin, year: vehicle.year },
          })),
          {
            stockNumber: "STK001359",
            vin: priorVehicles[1_359]?.vin ?? null,
            year: 2014,
            make: "FORD",
            model: "FOCUS",
            enrichment: { vin: priorVehicles[1_359]?.vin ?? "", year: 2014 },
          },
          ...priorVehicles.slice(1_360, 1_403).map((vehicle) => ({
            stockNumber: vehicle.stockNumber ?? "",
            vin: vehicle.vin,
            year: vehicle.year,
            make: vehicle.make,
            model: vehicle.model,
            enrichment: { vin: vehicle.vin, year: vehicle.year },
          })),
        ];

        const joined = AuthoritativeRosterJoin.join({
          yardCode: yard.code,
          authoritativeRoster,
          enrichmentList,
          merge: (roster, enrich) =>
            roster.year === enrich.year
              ? rosterEnrichmentAgreed({ vin: enrich.vin, stock: roster.stock })
              : rosterEnrichmentConflict({
                  detail: `Year conflict: roster=${roster.year} vs enrichment=${enrich.year}`,
                  vin: enrich.vin,
                }),
        });

        return {
          cars: joined.agreed,
          enrichmentDiscrepancies: joined.discrepancies,
          claimedTotal: { scope: "yard", count: authoritativeRoster.length },
        };
      },
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y, row.stock)),
    };

    const store = createInMemoryPartStore();

    const result = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: "joliet-asymmetric-join",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", jsonAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([[yard.code, 1_403]]),
          priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
        },
        now: () => 1_700_086_400_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(result)) {
      const outcome = result.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        // 1,340 agreed + 19 prior stock+YMM confirmed = 1,359 observed; conflict is in keptVehicles (NOT observed!)
        expect(outcome.observedCount).toBe(1_359);
        expect(outcome.confirmedFromPriorRoster).toBe(19);
        expect(outcome.waitingForVinCount).toBe(45);
        expect(outcome.enrichmentOnlyDroppedCount).toBe(43);
        expect(outcome.keptVehicles).toHaveLength(1);
        expect(outcome.keptVehicles[0]?.vin).toBe(priorVehicles[1_359]?.vin);
        expect(outcome.keptVehicles[0]?.source).toBe("two-list-conflict");
        expect(outcome.unsettledShareRatio).toBeCloseTo(46 / 1_405, 4);
      }

      const published = [];

      for (const partRef of result.vehicleParts) {
        for (const entry of await Effect.runPromise(
          EngineProgress.readVehiclePart(store, partRef),
        )) {
          published.push(entry);
        }
      }

      // Only the 1,359 observed cars are in vehicleParts; kept conflict car is NOT stamped today!
      expect(published).toHaveLength(1_359);
      expect(published.some((e) => e.vehicle.stockNumber === "STK001340")).toBe(true);
      expect(published.some((e) => e.vehicle.stockNumber === "STK001359")).toBe(false);
      expect(published.some((e) => e.vehicle.stockNumber === "STK990000")).toBe(false);
      expect(published.some((e) => e.vehicle.stockNumber === "STK001360")).toBe(false);
    }
  });

  test("unreadable slice kept VINs are emitted in keptVehicles (NOT vehicleParts, NOT observedCount) and combined >30% holds yard", async () => {
    const yard = makeYard("slice-yard", 1);

    const priorVehicles = Array.from({ length: 100 }, (_, idx) =>
      makeVehicle(`1FAHP3F20GL${String(200000 + idx)}`, yard, `STK${idx}`),
    );

    const makeDef = (
      newWaitingCount: number,
    ): SourceDefinition<{ readonly vin: string }, undefined> => ({
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://pickers.test", platform: "vinplus", transport: "http" },
      pagination: { kind: "none", reason: "Combined 30% cap test." },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://pickers.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: priorVehicles.slice(0, 65).map((vehicle) => ({
          yardCode: yard.code,
          identityKey: vehicle.vin,
          row: { vin: vehicle.vin },
        })),
        unreadable: {
          yardCode: yard.code,
          sliceKey: "FORD",
          reason: "Upstream slice 503",
          advertisedCount: 15,
        },
        claimedTotal: { scope: "yard", count: 65 + 15 + newWaitingCount },
        enrichmentDiscrepancies: Array.from({ length: newWaitingCount }, (_, idx) => ({
          yardCode: yard.code,
          stockNumber: `NEW${idx}`,
          vin: null,
          year: 2021,
          make: "HONDA",
          model: "CIVIC",
          kind: "roster-only" as const,
          detail: "New car waiting for VIN",
        })),
      }),
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y, row.vin.slice(-6))),
    });

    const priorState = {
      priorCountsByYard: new Map([[yard.code, 100]]),
      // Case-insensitive match test: sliceKey is "FORD", prior map uses lowercase "ford"!
      priorVehiclesByYardSlice: new Map([[`${yard.code}::ford`, priorVehicles.slice(65, 80)]]),
      priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
    };

    // 15% unreadable slice + 10% waitingForVin = 25% <= 30% -> Accepted with 15 keptVehicles, 65 observedCount!
    const storeOk = createInMemoryPartStore();

    const underCap = await Effect.runPromise(
      runEngineChunk({
        definition: makeDef(10),
        day: "2026-12-27",
        runId: "under-30pct",
        cursor: null,
        partStore: storeOk,
        transports: { adapters: new Map([["http", jsonAdapter()]]) },
        priorState,
        now: () => 1_700_050_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(underCap)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(underCap)) {
      const outcome = underCap.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.observedCount).toBe(65);
        expect(outcome.keptVehicles).toHaveLength(15);
        expect(outcome.keptVehicles.every((k) => k.source === "unreadable-slice")).toBe(true);
      }

      const published = [];

      for (const ref of underCap.vehicleParts) {
        for (const e of await Effect.runPromise(EngineProgress.readVehiclePart(storeOk, ref))) {
          published.push(e);
        }
      }

      // Kept slice vehicles are NOT added to vehicleParts (publisher never stamps today's last_seen_at!)
      expect(published).toHaveLength(65);
    }

    // 15% unreadable slice + 20% waitingForVin = 35% > 30% -> Held as KeptYard!
    const overCap = await Effect.runPromise(
      runEngineChunk({
        definition: makeDef(20),
        day: "2026-12-27",
        runId: "over-30pct",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", jsonAdapter()]]) },
        priorState,
        now: () => 1_700_050_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(overCap)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(overCap)) {
      const outcome = overCap.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unsettled-share-cap-exceeded");
      }
    }
  });
});

describe("Engine primitives: sessionBootstrap, stream bodyMode, toVehicle rejection, per-yard TransportAdapter", () => {
  test("executes sessionBootstrap (403 cookie challenge), stream bodyMode, explicit rejection VIN preservation, and per-yard TransportAdapter", async () => {
    const yard = makeYard("bigd-main", 1);
    const seenHeaders: Readonly<Record<string, string>>[] = [];
    let sawStream = false;
    let customAdapterCalls = 0;

    const store = createInMemoryPartStore();

    interface Row {
      readonly vin: string;
      readonly valid: boolean;
    }

    const definition: SourceDefinition<Row, undefined> = {
      source: "bigd",
      yards: { kind: "static", yards: [yard] },
      site: {
        baseUrl: "https://bigd.test",
        platform: "custom",
        transport: "http",
        yardTransports: { [yard.code]: "proxy" },
        sessionBootstrap: { url: "https://bigd.test/", acceptStatuses: [200, 403] },
      },
      pagination: { kind: "single-response", verifiesCompleteTotal: true },
      start: () => ({
        pages: [
          {
            key: "inv-stream",
            kind: "listing",
            url: "https://bigd.test/inventory/",
            expectedMime: "text/html",
            bodyMode: "stream",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: async (_page, body) => {
        sawStream = PageBody.isStream(body);
        const text = await PageBody.readText(body);

        return {
          cars: [
            {
              yardCode: yard.code,
              identityKey: "1HGCM82633A111111",
              row: { vin: "1HGCM82633A111111", valid: text.includes("STREAM-OK") },
            },
            {
              yardCode: yard.code,
              identityKey: "1HGCM82633A111112",
              row: { vin: "1HGCM82633A111112", valid: text.includes("STREAM-OK") },
            },
            {
              yardCode: yard.code,
              identityKey: "1HGCM82633A111113",
              row: { vin: "1HGCM82633A111113", valid: text.includes("STREAM-OK") },
            },
            {
              yardCode: yard.code,
              identityKey: "1HGCM82633A222222",
              row: { vin: "1HGCM82633A222222", valid: false },
            },
          ],
          claimedTotal: { scope: "yard", count: 4 },
        };
      },
      toVehicle: (row, y) =>
        row.valid
          ? VehicleResult.accepted(makeVehicle(row.vin, y, "S1"))
          : VehicleResult.rejected("Missing required year", row.vin),
    };

    const httpAdapter: TransportAdapter = {
      kind: "http",
      name: "bootstrap-http",
      send: (req) =>
        Effect.sync(() => {
          seenHeaders.push(req.headers);

          return {
            status: 403,
            finalUrl: req.url,
            headers: { "set-cookie": "session_token=abc123; Path=/" },
            body: "challenge",
            bytes: 9,
          };
        }),
    };

    const yardStreamAdapter: TransportAdapter = {
      kind: "proxy",
      name: "custom-yard-stream",
      send: (req) =>
        Effect.sync(() => {
          customAdapterCalls += 1;
          seenHeaders.push(req.headers);

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("<html>STREAM-OK</html>"));
              controller.close();
            },
          });

          return {
            status: 200,
            finalUrl: req.url,
            headers: { "content-type": "text/html" },
            body: stream,
            bytes: 22,
          };
        }),
    };

    const transports: TransportRegistry = {
      adapters: new Map([
        ["http", httpAdapter],
        ["proxy", yardStreamAdapter],
      ]),
    };

    const result = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: "run-primitives",
        cursor: null,
        partStore: store,
        transports,
        now: () => 1_750_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result)).toBe(true);
    expect(sawStream).toBe(true);
    expect(customAdapterCalls).toBe(2);
    expect(seenHeaders[1]?.cookie).toBe("session_token=abc123");

    if (ChunkRunOutcome.$is("Complete")(result)) {
      expect(result.counts.accepted).toBe(3);
      expect(result.counts.rejected).toBe(1);
      const firstObservedRef = result.observedVinParts[0];
      expect(firstObservedRef).toBeDefined();

      if (firstObservedRef !== undefined) {
        const observed = await Effect.runPromise(
          EngineProgress.readObservedVinPart(store, firstObservedRef),
        );

        expect(observed.some((entry) => entry.vin === "1HGCM82633A222222" && !entry.accepted)).toBe(
          true,
        );
      }
    }
  });
});
