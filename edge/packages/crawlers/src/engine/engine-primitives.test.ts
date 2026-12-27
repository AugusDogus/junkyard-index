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
import { CRAWLER_REGISTRY, CrawlerRegistry } from "./registry.ts";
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

describe("Engine limits, registry, and YardService reuse", () => {
  test("enforces 24h default lifetime, allows 72h URG override with reason, rejects undocumented/out-of-bounds overrides", async () => {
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
      EngineLimits.resolve({
        requestTimeoutMs: documentedOverride(45_000, "slow"),
      }),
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

  test("derives container routing from SiteConfig transport and maxBodyBytes", () => {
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

    expect(
      EngineLimits.requiresContainer({
        baseUrl: "https://urgiis.test",
        platform: "urgiis",
        transport: "http",
        yardTransports: { tilghmans: "proxy" },
      }),
    ).toBe(true);
  });

  test("reuses exact YardService type and helpers from @junkyard-index/inventory/yard-service", () => {
    expect(YardService.resolve("pickers", "pickers-texarkana")).toEqual({ kind: "self_service" });
    expect(YardService.label({ kind: "both" })).toBe("Self & full service");
  });

  test("default CrawlerRegistry flips zero live sources and supports one-line toggle", () => {
    expect(CrawlerRegistry.engineSources(CRAWLER_REGISTRY)).toEqual([]);
    expect(CrawlerRegistry.isEngineEnabled(CRAWLER_REGISTRY, "pickers")).toBe(false);
    expect(CrawlerRegistry.getEngineSource(CRAWLER_REGISTRY, "pickers")).toBeNull();
  });
});

describe("Asymmetric authoritative-roster + enrichment-list join rule", () => {
  test("joliet case: ~1,360 confirmed (incl. prior stock+YMM match seen today), 45 new waiting for VIN (~3.2%), 43 API-only marked missing, conflict kept with own lastSeenAt", async () => {
    const yard = makeYard("joliet-il", 464);
    const priorLastSeenAt = 1_700_000_000_000;
    const nowMs = 1_700_086_400_000;

    // Prior inventory has 1,403 vehicles:
    // - 0..1,339 (1,340): on yard's list AND enrichment API agrees -> confirmed, fresh last_seen_at
    // - 1,340..1,358 (19): on yard's list, missing from enrichment API, stock + YMM agree -> confirmed seen today (fresh last_seen_at, prior VIN), NOT counted in 30% cap
    // - 1,359 (1): on yard's list AND enrichment API, year conflicts -> kept with OWN prior last_seen_at, counted in 30% cap
    // - 1,360..1,402 (43): ONLY in enrichment API (removed from yard's list) -> NOT kept (goes missing in normal 72h way), NOT counted in 30% cap
    // Plus 45 brand-new cars on yard's list with no enrichment VIN yet -> left out, waitingForVinCount = 45 (~3.2%), counted in 30% cap
    const priorVehicles = Array.from({ length: 1_403 }, (_, idx) => {
      const vin = `1FAHP3F20GL${String(100000 + idx)}`;
      const stock = `STK${String(idx).padStart(6, "0")}`;

      return { vehicle: makeVehicle(vin, yard, stock), lastSeenAt: priorLastSeenAt - idx * 100 };
    });

    interface JoinedRow {
      readonly vin: string;
      readonly stock: string;
    }

    const definition: SourceDefinition<JoinedRow, undefined> = {
      source: "joliet",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://joliet.test", platform: "vinplus", transport: "http" },
      pagination: { kind: "single-response", verifiesCompleteTotal: true },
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
          // 1,340 agreed
          ...priorVehicles.slice(0, 1_340).map((item) => ({
            stockNumber: item.vehicle.stockNumber ?? "",
            year: item.vehicle.year,
            make: item.vehicle.make,
            model: item.vehicle.model,
            row: { stock: item.vehicle.stockNumber ?? "", year: item.vehicle.year },
          })),
          // 19 roster-only that match prior stock + YMM -> confirmed seen today!
          ...priorVehicles.slice(1_340, 1_359).map((item) => ({
            stockNumber: item.vehicle.stockNumber ?? "",
            year: item.vehicle.year,
            make: item.vehicle.make,
            model: item.vehicle.model,
            row: { stock: item.vehicle.stockNumber ?? "", year: item.vehicle.year },
          })),
          // 1 conflict (year differs between native roster and enrichment API)
          {
            stockNumber: priorVehicles[1_359]?.vehicle.stockNumber ?? "STK001359",
            year: 2017,
            make: "FORD",
            model: "FOCUS",
            row: { stock: "STK001359", year: 2017 },
          },
          // 45 brand-new cars on yard's list without VIN yet
          ...Array.from({ length: 45 }, (_, idx) => ({
            stockNumber: `STK99${String(idx).padStart(4, "0")}`,
            year: 2021,
            make: "TOYOTA",
            model: "CAMRY",
            row: { stock: `STK99${String(idx).padStart(4, "0")}`, year: 2021 },
          })),
        ];

        const enrichmentList = [
          // 1,340 agreed
          ...priorVehicles.slice(0, 1_340).map((item) => ({
            stockNumber: item.vehicle.stockNumber ?? "",
            vin: item.vehicle.vin,
            year: item.vehicle.year,
            make: item.vehicle.make,
            model: item.vehicle.model,
            enrichment: { vin: item.vehicle.vin, year: item.vehicle.year },
          })),
          // 1 conflict
          {
            stockNumber: priorVehicles[1_359]?.vehicle.stockNumber ?? "STK001359",
            vin: priorVehicles[1_359]?.vehicle.vin ?? null,
            year: 2014,
            make: "FORD",
            model: "FOCUS",
            enrichment: {
              vin: priorVehicles[1_359]?.vehicle.vin ?? "",
              year: 2014,
            },
          },
          // 43 enrichment-only (yard no longer lists them -> go missing in normal 72h way)
          ...priorVehicles.slice(1_360, 1_403).map((item) => ({
            stockNumber: item.vehicle.stockNumber ?? "",
            vin: item.vehicle.vin,
            year: item.vehicle.year,
            make: item.vehicle.make,
            model: item.vehicle.model,
            enrichment: { vin: item.vehicle.vin, year: item.vehicle.year },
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
          claimedTotal: { scope: "yard", count: joined.agreed.length },
        };
      },
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y, row.stock)),
    };

    const store = createInMemoryPartStore();

    const adapter: TransportAdapter = {
      kind: "http",
      name: "mock-joliet",
      send: (req) =>
        Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body: "{}",
          bytes: 2,
        }),
    };

    const result = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: "joliet-asymmetric-join",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", adapter]]) },
        priorState: {
          priorCountsByYard: new Map([[yard.code, 1_403]]),
          priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
        },
        now: () => nowMs,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(result)) {
      const outcome = result.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        // 1,340 agreed + 19 confirmed from prior roster = 1,359 confirmed; + 1 kept conflict = 1,360 published
        expect(outcome.observedCount).toBe(1_359);
        expect(outcome.confirmedFromPriorRoster).toBe(19);
        expect(outcome.waitingForVinCount).toBe(45);
        expect(outcome.enrichmentOnlyDroppedCount).toBe(43);
        expect(outcome.keptConflicts).toHaveLength(1);
        expect(outcome.vehicleCount).toBe(1_360);
        // Unsettled = 45 waitingForVin + 1 conflict = 46 / 1,405 = ~3.27% (well under 30%!)
        expect(outcome.unsettledShareRatio).toBeCloseTo(46 / 1_405, 4);
      }

      // Diagnostics report waitingForVinCount and enrichmentOnlyDroppedCount at run level
      expect(result.diagnostics.waitingForVinCount).toBe(45);
      expect(result.diagnostics.enrichmentOnlyDroppedCount).toBe(43);
      expect(result.diagnostics.confirmedFromPriorRoster).toBe(19);
      expect(result.diagnostics.conflictCount).toBe(1);

      const published = [];

      for (const partRef of result.vehicleParts) {
        const entries = await Effect.runPromise(EngineProgress.readVehiclePart(store, partRef));

        for (const entry of entries) published.push(entry);
      }

      expect(published).toHaveLength(1_360);

      // Rule 1: Roster-only car matching prior stock + YMM is PRESENT and SEEN TODAY (last_seen_at updated -> preservedLastSeenAt undefined!)
      const priorRosterMatch = published.find((e) => e.vehicle.stockNumber === "STK001340");
      expect(priorRosterMatch).toBeDefined();
      expect(priorRosterMatch?.preservedLastSeenAt).toBeUndefined();

      // Rule 2: New car without VIN yet is LEFT OUT
      expect(published.some((e) => e.vehicle.stockNumber === "STK990000")).toBe(false);

      // Rule 3: Enrichment-only car (removed from yard's list) is NOT kept (goes missing in normal 72h way)
      expect(published.some((e) => e.vehicle.stockNumber === "STK001360")).toBe(false);

      // Rule 4: Conflicting car is KEPT with its OWN prior last_seen_at unchanged
      const keptConflict = published.find((e) => e.vehicle.stockNumber === "STK001359");
      expect(keptConflict).toBeDefined();
      expect(keptConflict?.preservedLastSeenAt).toBe(priorLastSeenAt - 1_359 * 100);
    }
  });

  test("stock match with disagreeing year/make/model is treated as conflict (kept with own lastSeenAt, NOT seen today)", async () => {
    const yard = makeYard("ymm-mismatch", 1);
    const priorLastSeenAt = 1_700_000_000_000;

    const priorVehicles = [
      {
        vehicle: makeVehicle("1FAHP3F20GL300001", yard, "STK0001", {
          year: 2017,
          make: "FORD",
          model: "FOCUS",
        }),
        lastSeenAt: priorLastSeenAt,
      },
      {
        vehicle: makeVehicle("1FAHP3F20GL300002", yard, "STK0002"),
        lastSeenAt: priorLastSeenAt,
      },
      {
        vehicle: makeVehicle("1FAHP3F20GL300003", yard, "STK0003"),
        lastSeenAt: priorLastSeenAt,
      },
      {
        vehicle: makeVehicle("1FAHP3F20GL300004", yard, "STK0004"),
        lastSeenAt: priorLastSeenAt,
      },
    ];

    const definition: SourceDefinition<
      { readonly vin: string; readonly stock: string },
      undefined
    > = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://pickers.test", platform: "vinplus", transport: "http" },
      pagination: { kind: "none", reason: "Unit test for YMM mismatch on stock reuse." },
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
        cars: priorVehicles.slice(1).map((item) => ({
          yardCode: yard.code,
          identityKey: item.vehicle.stockNumber ?? "",
          row: { vin: item.vehicle.vin, stock: item.vehicle.stockNumber ?? "" },
        })),
        enrichmentDiscrepancies: [
          {
            yardCode: yard.code,
            stockNumber: "STK0001",
            vin: null,
            year: 2020,
            make: "HONDA",
            model: "ACCORD",
            kind: "roster-only",
            detail: "Stock STK0001 now lists a different vehicle on native roster.",
          },
        ],
      }),
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y, row.stock)),
    };

    const store = createInMemoryPartStore();

    const adapter: TransportAdapter = {
      kind: "http",
      name: "mock",
      send: (req) =>
        Effect.succeed({ status: 200, finalUrl: req.url, headers: {}, body: "{}", bytes: 2 }),
    };

    const result = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: "ymm-conflict",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", adapter]]) },
        priorState: {
          priorCountsByYard: new Map([[yard.code, 4]]),
          priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
        },
        now: () => 1_700_050_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(result)) {
      const outcome = result.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.confirmedFromPriorRoster).toBe(0);
        expect(outcome.keptConflicts).toHaveLength(1);
        expect(outcome.keptConflicts[0]?.preservedLastSeenAt).toBe(priorLastSeenAt);
        expect(outcome.unsettledShareRatio).toBeCloseTo(0.25, 5);
      }
    }
  });

  test("30% hold threshold counts ONLY unreadable slices + conflicts + waitingForVin (NOT API-only removals or prior confirmed roster)", async () => {
    const yard = makeYard("combined-cap", 1);

    const priorVehicles = Array.from({ length: 100 }, (_, idx) => {
      const vin = `1FAHP3F20GL${String(200000 + idx)}`;

      return { vehicle: makeVehicle(vin, yard, `STK${idx}`), lastSeenAt: 1_700_000_000_000 };
    });

    // 15 unreadable slice + 20 waiting for VIN = 35 / 100 = 35% > 30% -> HELD
    const definition: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://pickers.test", platform: "vinplus", transport: "http" },
      pagination: { kind: "none", reason: "Single test check for combined 30% cap." },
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
        cars: priorVehicles.slice(0, 65).map((item) => ({
          yardCode: yard.code,
          identityKey: item.vehicle.vin,
          row: { vin: item.vehicle.vin },
        })),
        unreadable: {
          yardCode: yard.code,
          sliceKey: "ford",
          reason: "Upstream slice failed",
        },
        enrichmentDiscrepancies: Array.from({ length: 20 }, (_, idx) => ({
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
    };

    const store = createInMemoryPartStore();

    const adapter: TransportAdapter = {
      kind: "http",
      name: "mock",
      send: (req) =>
        Effect.succeed({ status: 200, finalUrl: req.url, headers: {}, body: "{}", bytes: 2 }),
    };

    const result = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: "combined-35pct",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", adapter]]) },
        priorState: {
          priorCountsByYard: new Map([[yard.code, 100]]),
          priorVehiclesByYardSlice: new Map([
            [`${yard.code}::ford`, priorVehicles.slice(65, 80).map((item) => item.vehicle)],
          ]),
          priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
        },
        now: () => 1_700_050_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(result)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(result)) {
      const outcome = result.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unsettled-share-cap-exceeded");
      }
    }
  });
});

describe("Engine primitives: sessionBootstrap, kvCache, previousBaseline, stream bodyMode, toVehicle rejection, pluggable TransportAdapter", () => {
  test("executes sessionBootstrap (403 cookie challenge), kvCache, previousBaseline carry, streaming bodyMode, explicit rejection VIN preservation, and per-yard TransportAdapter", async () => {
    const yard = makeYard("bigd-main", 1);
    const seenHeaders: Readonly<Record<string, string>>[] = [];
    let sawStream = false;
    let sawBaseline = false;
    let sawKvHit = false;
    let customAdapterCalls = 0;

    const store = createInMemoryPartStore();

    const baseline = await Effect.runPromise(
      EngineProgress.saveCarryBaseline(
        store,
        { source: "bigd", day: "2026-12-26", runId: "prev-run" },
        [{ key: "model::civic", hash: "h-prev", count: 1 }],
      ),
    );

    await Effect.runPromise(
      EngineProgress.writeKvEntry(
        store,
        "bigd",
        "detail:100",
        { trim: "TOURING" },
        1_800_000_000_000,
      ),
    );

    interface Row {
      readonly vin: string;
      readonly valid: boolean;
      readonly trim: string | null;
    }

    const definition: SourceDefinition<Row, undefined> = {
      source: "bigd",
      yards: { kind: "static", yards: [yard] },
      site: {
        baseUrl: "https://bigd.test",
        platform: "custom",
        transport: "http",
        sessionBootstrap: {
          url: "https://bigd.test/",
          acceptStatuses: [200, 403],
        },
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
            kvCacheKey: "detail:100",
          },
        ],
        initialState: undefined,
      }),
      read: async (_page, body, ctx) => {
        sawStream = PageBody.isStream(body);
        sawBaseline = ctx.previousBaseline.get("model::civic")?.hash === "h-prev";
        const cachedTrim = ctx.kvHits.get("detail:100")?.trim;
        sawKvHit = cachedTrim === "TOURING";
        const text = await PageBody.readText(body);

        return {
          cars: [
            {
              yardCode: yard.code,
              identityKey: "1HGCM82633A111111",
              row: {
                vin: "1HGCM82633A111111",
                valid: text.includes("STREAM-OK"),
                trim: cachedTrim === "TOURING" ? "TOURING" : null,
              },
            },
            {
              yardCode: yard.code,
              identityKey: "1HGCM82633A222222",
              row: {
                vin: "1HGCM82633A222222",
                valid: false,
                trim: null,
              },
            },
          ],
          claimedTotal: { scope: "yard", count: 2 },
          kvWrites: [{ key: "detail:200", value: { trim: "EX-L" }, ttlSeconds: 3600 }],
          carryFingerprint: { key: "model::civic", hash: "h-next", count: 1 },
        };
      },
      toVehicle: (row, y) =>
        row.valid
          ? VehicleResult.accepted({ ...makeVehicle(row.vin, y, "S1"), trim: row.trim })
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
      kind: "http",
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
      adapters: new Map([["http", httpAdapter]]),
      yardAdapters: new Map([[yard.code, yardStreamAdapter]]),
    };

    const result = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: "run-primitives",
        cursor: null,
        partStore: store,
        transports,
        priorState: {
          priorCountsByYard: new Map([[yard.code, 1]]),
          previousBaselineKey: baseline.key,
        },
        now: () => 1_750_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result)).toBe(true);
    expect(sawStream).toBe(true);
    expect(sawBaseline).toBe(true);
    expect(sawKvHit).toBe(true);
    expect(customAdapterCalls).toBe(1);
    expect(seenHeaders[1]?.cookie).toBe("session_token=abc123");

    if (ChunkRunOutcome.$is("Complete")(result)) {
      expect(result.counts.accepted).toBe(1);
      expect(result.counts.rejected).toBe(1);
      expect(result.diagnostics.rejectedDetails).toEqual([
        { yardCode: yard.code, reason: "Missing required year", vin: "1HGCM82633A222222" },
      ]);
      expect(result.baselineKey).not.toBeNull();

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

      const writtenKv = await Effect.runPromise(
        EngineProgress.readKvEntry(store, "bigd", "detail:200", 1_750_000_001_000),
      );

      expect(writtenKv).toEqual({ trim: "EX-L" });
    }
  });
});
