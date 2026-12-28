import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import {
  Schema,
  YardService,
  type CensusVehicle,
  type IngestionDay,
  type TransportKind,
  type YardDefinition,
} from "../engine/public.ts";
import { EngineProgress, type EngineCursorEnvelope } from "../engine/progress.ts";
import {
  createHttpTransportAdapter,
  type FetchLike,
  type TransportAdapter,
  type TransportRegistry,
} from "../engine/transport.ts";
import {
  createInMemoryPartStore,
  replayRecordedRun,
  type RecordedPageEntry,
  type RecordedRun,
} from "../testing/replay.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import {
  VINPLUS_API,
  VINPLUS_APP_ORIGIN,
  VINPLUS_SEARCH_URL,
  createVinplusApiOnlySource,
  createVinplusTwoListSource,
  vinplusApiHeaders,
  type VinplusNativeRow,
} from "./vinplus.ts";
import {
  VINPLUS_SILENT_CAP,
  planVinplusTwoListQueries,
  planVinplusYearBins,
  planVinplusYearBinsFromPrior,
  type VinplusSearchQuery,
} from "./vinplus-planner.ts";

const DAY: IngestionDay = "2026-12-27";

const JOLIET_YARD: YardDefinition = {
  code: "joliet-u-pull-it",
  name: "Joliet U-Pull-It",
  operator: "Joliet U-Pull-It",
  address: "100 Sample Rd",
  city: "Joliet",
  state: "IL",
  stateName: "Illinois",
  postalCode: "60433",
  lat: 41.525,
  lng: -88.0817,
  websiteUrl: "https://joliet.example/inventory",
  phone: "815-555-0100",
  email: null,
  service: YardService.resolve("joliet", "joliet-u-pull-it"),
  initialMinimumCount: 1,
};

function makeVin(index: number): string {
  return `1HGCM82633A${String(index).padStart(6, "0")}`;
}

function makeStock(index: number): string {
  return `J${String(index).padStart(5, "0")}`;
}

function makePriorVehicle(
  yard: YardDefinition,
  index: number,
  overrides?: Partial<CensusVehicle>,
): CensusVehicle {
  return {
    source: "joliet",
    vin: makeVin(index),
    year: 2015,
    make: "Honda",
    model: "Civic",
    color: "Blue",
    stockNumber: makeStock(index),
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
    row: "10",
    space: null,
    detailsUrl: yard.websiteUrl,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
    ...overrides,
  };
}

function makeYardInfoJson(opts: {
  readonly yardId: string;
  readonly status?: string;
  readonly hideSearch?: boolean;
  readonly demoFreshness?: boolean;
  readonly demoSynthesize?: boolean;
}): string {
  return JSON.stringify({
    success: true,
    yard_info: {
      yard_id: opts.yardId,
      status: opts.status ?? "active",
      features: {
        alert_only_mode: false,
        hide_vehicle_search: opts.hideSearch ?? false,
        demo_freshness_enabled: opts.demoFreshness ?? false,
        demo_synthesize_alert_matches: opts.demoSynthesize ?? false,
      },
    },
  });
}

function pageEntry(
  url: string,
  bodyText: string,
  opts?: {
    readonly method?: "GET" | "POST";
    readonly requestBody?: string | null;
    readonly contentType?: string;
  },
): RecordedPageEntry {
  const method = opts?.method ?? "GET";

  return {
    envelope: {
      version: 1,
      source: "joliet",
      day: DAY,
      runId: "test-vinplus-run",
      request: {
        method,
        url,
        requestBody: opts?.requestBody ?? null,
      },
      response: {
        status: 200,
        finalUrl: url,
        headers: {
          "content-type": opts?.contentType ?? "application/json",
        },
      },
    },
    bodyText,
  };
}

interface FakeApiMatch {
  readonly stock: string;
  readonly year: number;
  readonly vin: string | null;
  readonly make: string;
  readonly model: string;
  readonly color?: string | null;
  readonly vehicleRow?: string | null;
  readonly dateAdded?: string | null;
  readonly daysInYard?: number;
  readonly demoOffsetSeconds?: number | null;
  readonly locationId?: string | null;
}

const FakeSearchRequestSchema = Schema.fromJsonString(
  Schema.Struct({
    yard_id: Schema.optionalKey(Schema.String),
    year_min: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    year_max: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    make: Schema.optionalKey(Schema.NullOr(Schema.String)),
    model: Schema.optionalKey(Schema.NullOr(Schema.String)),
    location_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

const decodeFakeSearchRequest = Schema.decodeUnknownSync(FakeSearchRequestSchema);

function createFakeVinplusSearchWrapper(input: {
  readonly yardId: string;
  readonly vendorName: string;
  readonly rows: readonly FakeApiMatch[];
  readonly cap?: number;
  readonly recordedQueries?: VinplusSearchQuery[];
}): (baseFetch: FetchLike) => FetchLike {
  const cap = input.cap ?? VINPLUS_SILENT_CAP;

  return (baseFetch) => async (reqUrl, init) => {
    const url = reqUrl instanceof URL ? reqUrl.href : reqUrl;

    if (url !== VINPLUS_SEARCH_URL) return baseFetch(reqUrl, init);

    const parsed = decodeFakeSearchRequest(String(init?.body ?? "{}"));

    const yearMin = parsed.year_min ?? null;
    const yearMax = parsed.year_max ?? null;
    const make = parsed.make ?? null;
    const model = parsed.model ?? null;

    if (yearMin === null && yearMax === null && make === null && model === null) {
      return new Response(
        JSON.stringify({ error: "At least one search criterion required", success: false }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }

    input.recordedQueries?.push({ yearMin, yearMax, make, model });

    const matched = input.rows.filter((row) => {
      if (parsed.location_id !== undefined && parsed.location_id !== null) {
        if ((row.locationId ?? null) !== parsed.location_id) return false;
      }

      if (yearMin !== null && row.year < yearMin) return false;

      if (yearMax !== null && row.year > yearMax) return false;

      if (make !== null && row.make.trim().toUpperCase() !== make.trim().toUpperCase())
        return false;

      if (model !== null && row.model.trim().toUpperCase() !== model.trim().toUpperCase())
        return false;

      return true;
    });

    const sliced = matched.slice(0, cap);

    return new Response(
      JSON.stringify({
        success: true,
        match_count: sliced.length,
        matches: sliced.map((m) => ({
          stock: m.stock,
          year: m.year,
          yardLocation: input.vendorName,
          sourceSystem: "crush",
          vin: m.vin,
          make: m.make,
          model: m.model,
          color: m.color ?? "BLUE",
          vehicleRow: m.vehicleRow ?? "10",
          dateAdded: m.dateAdded ?? "2026-12-20",
          daysInYard: m.daysInYard ?? 5,
          demo_offset_seconds: m.demoOffsetSeconds ?? null,
        })),
        search_criteria: {
          yard_id: input.yardId,
          year_min: yearMin,
          year_max: yearMax,
          make,
          model,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

function makeSinglePageJolietSource(nativeRows: readonly VinplusNativeRow[]) {
  return createVinplusTwoListSource({
    source: "joliet",
    baseUrl: "https://joliet.example",
    yards: [
      {
        yard: JOLIET_YARD,
        operatorId: "joliet_upullit",
        locationId: null,
        vendorName: "Joliet U-Pull-It",
        stockPattern: /^J\d{5}$/u,
        appUrl: `${VINPLUS_APP_ORIGIN}/parts/joliet`,
        configUrl: `${VINPLUS_API}/api/yard-info/joliet_upullit`,
        inventoryUrl: "https://joliet.example/inventory",
        parseInventoryEntry: () => ({ kind: "rows", rows: nativeRows }),
      },
    ],
  });
}

function makeNativeRow(index: number, overrides?: Partial<VinplusNativeRow>): VinplusNativeRow {
  return {
    stock: makeStock(index),
    year: 2015,
    make: "HONDA",
    model: "Civic",
    color: "BLUE",
    row: "10",
    section: null,
    space: null,
    availableDate: "2026-12-20",
    imageUrl: null,
    detailsUrl: "https://joliet.example/inventory",
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
    ...overrides,
  };
}

function baseJolietRecording(runId: string): RecordedRun {
  return {
    source: "joliet",
    day: DAY,
    runId,
    pages: [
      pageEntry(
        `${VINPLUS_API}/api/yard-info/joliet_upullit`,
        makeYardInfoJson({ yardId: "joliet_upullit" }),
      ),
      pageEntry("https://joliet.example/inventory", "<html><body>ok</body></html>", {
        contentType: "text/html",
      }),
    ],
  };
}

describe("VinPlus year-range planner", () => {
  test("packs contiguous [1886..2100] bins <= 80 cars without gaps or overlaps and isolates > 80 single years", () => {
    const counts = new Map<number, number>([
      [1995, 30],
      [2000, 45],
      [2005, 67],
      [2006, 113],
      [2007, 108],
      [2008, 40],
      [2015, 35],
    ]);

    const bins = planVinplusYearBins(counts);

    expect(bins).toEqual([
      { yearMin: 1886, yearMax: 2004, make: null, model: null },
      { yearMin: 2005, yearMax: 2005, make: null, model: null },
      { yearMin: 2006, yearMax: 2006, make: null, model: null },
      { yearMin: 2007, yearMax: 2007, make: null, model: null },
      { yearMin: 2008, yearMax: 2100, make: null, model: null },
    ]);

    expect(planVinplusYearBins(new Map())).toEqual([
      { yearMin: 1886, yearMax: 2100, make: null, model: null },
    ]);
  });

  test("adds explicit (make, model) fallback queries for null-year and out-of-range (< 1886 or > 2100) native rows", () => {
    const rows: VinplusNativeRow[] = [
      makeNativeRow(1, { year: 2014, make: "FORD", model: "F150" }),
      makeNativeRow(2, { year: null, make: "FORD", model: "F150" }),
      makeNativeRow(3, { year: 1850, make: "CHEVROLET", model: "IMPALA" }),
      makeNativeRow(4, { year: 2150, make: "TOYOTA", model: "CAMRY" }),
      makeNativeRow(5, { year: null, make: "FORD", model: "F150" }),
    ];

    expect(planVinplusTwoListQueries(rows)).toEqual([
      { yearMin: 1886, yearMax: 2100, make: null, model: null },
      { yearMin: null, yearMax: null, make: "CHEVROLET", model: "IMPALA" },
      { yearMin: null, yearMax: null, make: "FORD", model: "F150" },
      { yearMin: null, yearMax: null, make: "TOYOTA", model: "CAMRY" },
    ]);
  });

  test("plans API-only bins from priorRun or falls back to wide [1886..2100] when absent", () => {
    expect(planVinplusYearBinsFromPrior(JOLIET_YARD.code, undefined)).toEqual([
      { yearMin: 1886, yearMax: 2100, make: null, model: null },
    ]);

    const priorVehicles: CensusVehicle[] = [];

    for (let i = 1; i <= 60; i += 1) {
      priorVehicles.push(makePriorVehicle(JOLIET_YARD, i, { year: 2005 }));
    }

    for (let i = 61; i <= 120; i += 1) {
      priorVehicles.push(makePriorVehicle(JOLIET_YARD, i, { year: 2012 }));
    }

    const bins = planVinplusYearBinsFromPrior(JOLIET_YARD.code, {
      priorCountsByYard: new Map([[JOLIET_YARD.code, priorVehicles.length]]),
      priorVehiclesByYard: new Map([[JOLIET_YARD.code, priorVehicles]]),
    });

    expect(bins).toEqual([
      { yearMin: 1886, yearMax: 2011, make: null, model: null },
      { yearMin: 2012, yearMax: 2100, make: null, model: null },
    ]);
  });
});

describe("VinPlus shared platform module", () => {
  test("Joliet Dec 27 lag case (~1,360 confirmed, 45 HTML-only waiting for VIN, 43 API-only marked missing) publishes instead of holding at 5%", async () => {
    const confirmedCount = 1360;
    const waitingCount = 45;
    const apiOnlyCount = 43;

    const nativeRows: VinplusNativeRow[] = [];
    const apiRows: FakeApiMatch[] = [];
    const priorVehicles: CensusVehicle[] = [];

    // Spread 1..1360 across 25 realistic years (1995..2019, ~55 cars/year).
    for (let i = 1; i <= confirmedCount; i += 1) {
      const year = 1995 + ((i - 1) % 25);
      const model = i % 2 === 0 ? "Accord" : "Civic";
      nativeRows.push(makeNativeRow(i, { year, model }));
      apiRows.push({ stock: makeStock(i), year, vin: makeVin(i), make: "HONDA", model });
      priorVehicles.push(makePriorVehicle(JOLIET_YARD, i, { year, model }));
    }

    // 1361..1405: 45 new arrivals on native HTML roster, not yet in VinPlus API (no VIN yet).
    for (let i = confirmedCount + 1; i <= confirmedCount + waitingCount; i += 1) {
      nativeRows.push(makeNativeRow(i, { year: 2019, model: "Civic" }));
    }

    // 2001..2043: 43 vehicles still returned by VinPlus API, but removed from native yard roster.
    for (let i = 2001; i < 2001 + apiOnlyCount; i += 1) {
      const year = 2000 + ((i - 2001) % 15);
      apiRows.push({ stock: makeStock(i), year, vin: makeVin(i), make: "HONDA", model: "Civic" });
      priorVehicles.push(makePriorVehicle(JOLIET_YARD, i, { year, model: "Civic" }));
    }

    const queries: VinplusSearchQuery[] = [];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording: baseJolietRecording("joliet-lag-case"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "joliet_upullit",
          vendorName: "Joliet U-Pull-It",
          rows: apiRows,
          recordedQueries: queries,
        }),
        priorState: {
          priorCountsByYard: new Map([[JOLIET_YARD.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[JOLIET_YARD.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome === undefined || !VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) return;

    expect(outcome.observedCount).toBe(confirmedCount);
    expect(outcome.waitingForVinCount).toBe(waitingCount);
    expect(outcome.enrichmentOnlyDroppedCount).toBe(apiOnlyCount);
    expect(outcome.confirmedFromPriorRoster).toBe(0);
    expect(outcome.keptVehicles).toHaveLength(0);
    expect(result.vehicles).toHaveLength(confirmedCount);
    expect(queries.length).toBeLessThan(35);
  });

  test("asymmetric two-list join confirms prior roster cars when YMM agrees, rejects YMM mismatch, and keeps conflicts", async () => {
    const nativeRows: VinplusNativeRow[] = [];

    for (let i = 1; i <= 8; i += 1) nativeRows.push(makeNativeRow(i));

    nativeRows.push(makeNativeRow(9, { make: "HONDA", model: "Civic", year: 2015 }));
    nativeRows.push(makeNativeRow(10, { make: "HONDA", model: "CR-V", year: 2018 }));
    nativeRows.push(makeNativeRow(11, { make: "HONDA", model: "Civic", year: 2015 }));
    nativeRows.push(makeNativeRow(12, { make: "HONDA", model: "Civic", year: 2016 }));

    const priorVehicles: CensusVehicle[] = [];

    for (let i = 1; i <= 10; i += 1) priorVehicles.push(makePriorVehicle(JOLIET_YARD, i));

    priorVehicles.push(makePriorVehicle(JOLIET_YARD, 12, { year: 2015 }));
    priorVehicles.push(makePriorVehicle(JOLIET_YARD, 13));

    const apiRows: FakeApiMatch[] = [];

    for (let i = 1; i <= 8; i += 1) {
      apiRows.push({
        stock: makeStock(i),
        year: 2015,
        vin: makeVin(i),
        make: "HONDA",
        model: "Civic",
      });
    }

    apiRows.push({
      stock: makeStock(12),
      year: 2015,
      vin: makeVin(12),
      make: "HONDA",
      model: "Civic",
    });
    apiRows.push({
      stock: makeStock(13),
      year: 2015,
      vin: makeVin(13),
      make: "HONDA",
      model: "Civic",
    });

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording: baseJolietRecording("vinplus-join-rules"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "joliet_upullit",
          vendorName: "Joliet U-Pull-It",
          rows: apiRows,
        }),
        priorState: {
          priorCountsByYard: new Map([[JOLIET_YARD.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[JOLIET_YARD.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome === undefined || !VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) return;

    expect(outcome.observedCount).toBe(9);
    expect(outcome.confirmedFromPriorRoster).toBe(1);
    expect(outcome.waitingForVinCount).toBe(2);
    expect(outcome.enrichmentOnlyDroppedCount).toBe(1);
    expect(outcome.keptVehicles.map((k) => k.vin)).toEqual([makeVin(12)]);
    expect(outcome.keptVehicles[0]?.source).toBe("two-list-conflict");
    const publishedVins = new Set(result.vehicles.map((v) => v.vehicle.vin));
    expect(publishedVins.has(makeVin(9))).toBe(true);
    expect(publishedVins.has(makeVin(10))).toBe(false);
    expect(publishedVins.has(makeVin(13))).toBe(false);
  });

  test("holds yard when conflicts + waiting-for-VIN exceed 30% unsettled cap", async () => {
    const nativeRows: VinplusNativeRow[] = [];

    for (let i = 1; i <= 10; i += 1) nativeRows.push(makeNativeRow(i));

    const apiRows: FakeApiMatch[] = [];

    for (let i = 1; i <= 6; i += 1) {
      apiRows.push({
        stock: makeStock(i),
        year: 2015,
        vin: makeVin(i),
        make: "HONDA",
        model: "Civic",
      });
    }

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording: baseJolietRecording("vinplus-over-30-hold"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "joliet_upullit",
          vendorName: "Joliet U-Pull-It",
          rows: apiRows,
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
      expect(outcome.reason).toBe("unsettled-share-cap-exceeded");
    }
  });

  test("vinplusApiHeaders omits Origin and Referer when hiddenSearch is true", () => {
    expect(vinplusApiHeaders(`${VINPLUS_APP_ORIGIN}/parts/pocatello`, true)).toBeUndefined();
    expect(vinplusApiHeaders(`${VINPLUS_APP_ORIGIN}/parts/pickers-texarkana`, false)).toEqual({
      Origin: VINPLUS_APP_ORIGIN,
      Referer: `${VINPLUS_APP_ORIGIN}/parts/pickers-texarkana`,
    });
  });

  test("preserves structured bad-row metadata on rejected truncated-VIN rows", async () => {
    const nativeRows: VinplusNativeRow[] = [
      makeNativeRow(1, { year: 2015, make: "HONDA", model: "Civic" }),
      makeNativeRow(2, { year: 2007, make: "CHEVROLET", model: "MALIBU" }),
    ];

    const apiRows: FakeApiMatch[] = [
      { stock: makeStock(1), year: 2015, vin: makeVin(1), make: "HONDA", model: "Civic" },
      {
        stock: makeStock(2),
        year: 2007,
        vin: "1G1ZS58FX7F15381",
        make: "CHEVROLET",
        model: "MALIBU",
      },
    ];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording: baseJolietRecording("vinplus-bad-row-context"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "joliet_upullit",
          vendorName: "Joliet U-Pull-It",
          rows: apiRows,
        }),
      }),
    );

    expect(result.rejectedDetails).toHaveLength(1);
    expect(result.rejectedDetails[0]?.context).toEqual({
      stockNumber: makeStock(2),
      partialVin: "1G1ZS58FX7F15381",
      year: 2007,
      make: "Chevrolet",
      model: "MALIBU",
    });
  });

  test("holds yard when demo_freshness_enabled or demo_synthesize_alert_matches is true", async () => {
    for (const [label, opts] of [
      ["demo_freshness_enabled", { yardId: "joliet_upullit", demoFreshness: true }],
      ["demo_synthesize_alert_matches", { yardId: "joliet_upullit", demoSynthesize: true }],
    ] as const) {
      const recording: RecordedRun = {
        source: "joliet",
        day: DAY,
        runId: `vinplus-demo-guard-${label}`,
        pages: [pageEntry(`${VINPLUS_API}/api/yard-info/joliet_upullit`, makeYardInfoJson(opts))],
      };

      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: makeSinglePageJolietSource([makeNativeRow(1)]),
          recording,
        }),
      );

      expect(ChunkRunOutcome.$is("Failed")(result.finalOutcome)).toBe(true);

      if (!ChunkRunOutcome.$is("Failed")(result.finalOutcome)) return;

      const outcome = result.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("owner-or-config-changed");
      }
    }
  });

  test("rejects any VinPlus search match with non-null demo_offset_seconds", async () => {
    const nativeRows: VinplusNativeRow[] = [];
    const apiRows: FakeApiMatch[] = [];

    for (let i = 1; i <= 8; i += 1) {
      nativeRows.push(makeNativeRow(i));
      apiRows.push({
        stock: makeStock(i),
        year: 2015,
        vin: makeVin(i),
        make: "HONDA",
        model: "Civic",
        demoOffsetSeconds: null,
      });
    }

    nativeRows.push(makeNativeRow(9));
    apiRows.push({
      stock: makeStock(9),
      year: 2015,
      vin: makeVin(9),
      make: "HONDA",
      model: "Civic",
      demoOffsetSeconds: 120,
    });

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording: baseJolietRecording("vinplus-demo-offset"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "joliet_upullit",
          vendorName: "Joliet U-Pull-It",
          rows: apiRows,
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    const vins = new Set(result.vehicles.map((e) => e.vehicle.vin));
    expect(vins.has(makeVin(1))).toBe(true);
    expect(vins.has(makeVin(9))).toBe(false);
    expect(result.rejectedDetails.some((d) => d.context?.stockNumber === makeStock(9))).toBe(true);
  });

  test("splits on exact match_count === 100 across year bisect -> make split -> model split", async () => {
    // Build a single year (2010) with exactly 100 FORD cars across 2 models (60 F150, 40 FOCUS)
    // plus 10 TOYOTA CAMRY in 2010, plus 15 HONDA CIVIC in 2005.
    // - Initial plan: [1886..2009] (15 cars), [2010..2010] (110 cars > 80 -> single-year bin), [2011..2100] (0 cars)
    // - [2010..2010] hits >= 100 -> splits by make: FORD, TOYOTA
    // - (2010, FORD) returns EXACTLY 100 -> MUST split by model: F150 (60), FOCUS (40)!
    // Also add 85 extra API-only cars to [1886..2009] (in 2004) so [1886..2009] hits EXACTLY 100 and MUST bisect!
    const nativeRows: VinplusNativeRow[] = [];
    const apiRows: FakeApiMatch[] = [];
    let idx = 1;

    for (let i = 0; i < 15; i += 1) {
      nativeRows.push(makeNativeRow(idx, { year: 2005, make: "HONDA", model: "Civic" }));
      apiRows.push({
        stock: makeStock(idx),
        year: 2005,
        vin: makeVin(idx),
        make: "HONDA",
        model: "Civic",
      });
      idx += 1;
    }

    for (let i = 0; i < 60; i += 1) {
      nativeRows.push(makeNativeRow(idx, { year: 2010, make: "FORD", model: "F150" }));
      apiRows.push({
        stock: makeStock(idx),
        year: 2010,
        vin: makeVin(idx),
        make: "FORD",
        model: "F150",
      });
      idx += 1;
    }

    for (let i = 0; i < 40; i += 1) {
      nativeRows.push(makeNativeRow(idx, { year: 2010, make: "FORD", model: "FOCUS" }));
      apiRows.push({
        stock: makeStock(idx),
        year: 2010,
        vin: makeVin(idx),
        make: "FORD",
        model: "FOCUS",
      });
      idx += 1;
    }

    for (let i = 0; i < 10; i += 1) {
      nativeRows.push(makeNativeRow(idx, { year: 2010, make: "TOYOTA", model: "CAMRY" }));
      apiRows.push({
        stock: makeStock(idx),
        year: 2010,
        vin: makeVin(idx),
        make: "TOYOTA",
        model: "CAMRY",
      });
      idx += 1;
    }

    // 85 API-only cars in 2004 push [1886..2009] to exact 100 (15 + 85 = 100).
    for (let i = 0; i < 85; i += 1) {
      apiRows.push({
        stock: makeStock(5000 + i),
        year: 2004,
        vin: makeVin(5000 + i),
        make: "NISSAN",
        model: "ALTIMA",
      });
    }

    const queries: VinplusSearchQuery[] = [];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording: baseJolietRecording("vinplus-exact-100-split"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "joliet_upullit",
          vendorName: "Joliet U-Pull-It",
          rows: apiRows,
          recordedQueries: queries,
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.vehicles).toHaveLength(125);

    // Confirm multi-year exact-100 bisected [1886..2009] -> [1886..1947] & [1948..2009] -> ...
    expect(queries.some((q) => q.yearMin === 1886 && q.yearMax === 1947)).toBe(true);
    // Confirm single-year 2010 split by make
    expect(
      queries.some(
        (q) => q.yearMin === 2010 && q.yearMax === 2010 && q.make === "FORD" && q.model === null,
      ),
    ).toBe(true);
    expect(
      queries.some(
        (q) => q.yearMin === 2010 && q.yearMax === 2010 && q.make === "TOYOTA" && q.model === null,
      ),
    ).toBe(true);
    // Confirm exact-100 (2010, FORD) split by model
    expect(
      queries.some(
        (q) => q.yearMin === 2010 && q.yearMax === 2010 && q.make === "FORD" && q.model === "F150",
      ),
    ).toBe(true);
    expect(
      queries.some(
        (q) => q.yearMin === 2010 && q.yearMax === 2010 && q.make === "FORD" && q.model === "FOCUS",
      ),
    ).toBe(true);
  });

  test("fails yard closed when a leaf (year, make, model) returns >= 100 (never admits partial data)", async () => {
    const nativeRows: VinplusNativeRow[] = [];
    const apiRows: FakeApiMatch[] = [];

    // 5 normal cars in 2012 (would succeed in an earlier uncapped bin).
    for (let i = 1; i <= 5; i += 1) {
      nativeRows.push(makeNativeRow(i, { year: 2012, make: "TOYOTA", model: "CAMRY" }));
      apiRows.push({
        stock: makeStock(i),
        year: 2012,
        vin: makeVin(i),
        make: "TOYOTA",
        model: "CAMRY",
      });
    }

    // Exactly 100 cars in a single (2015, HONDA, Civic) leaf.
    for (let i = 101; i <= 200; i += 1) {
      nativeRows.push(makeNativeRow(i, { year: 2015, make: "HONDA", model: "Civic" }));
      apiRows.push({
        stock: makeStock(i),
        year: 2015,
        vin: makeVin(i),
        make: "HONDA",
        model: "Civic",
      });
    }

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording: baseJolietRecording("vinplus-leaf-100-fail"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "joliet_upullit",
          vendorName: "Joliet U-Pull-It",
          rows: apiRows,
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(result.finalOutcome)).toBe(true);
    expect(result.vehicles).toHaveLength(0);

    if (!ChunkRunOutcome.$is("Failed")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
      expect(outcome.reason).toBe("owner-or-config-changed");
      expect(outcome.detail).toContain("leaf query");
      expect(outcome.detail).toContain("match_count=100");
    }
  });

  test("executes explicit (make, model) fallback queries for null-year and out-of-range native rows", async () => {
    const nativeRows: VinplusNativeRow[] = [
      makeNativeRow(1, { year: 2015, make: "HONDA", model: "Civic" }),
      makeNativeRow(2, { year: 2016, make: "HONDA", model: "Civic" }),
      makeNativeRow(3, { year: 2017, make: "HONDA", model: "Civic" }),
      makeNativeRow(4, { year: 2018, make: "HONDA", model: "Civic" }),
      makeNativeRow(5, { year: 2019, make: "HONDA", model: "Civic" }),
      makeNativeRow(6, { year: 2020, make: "HONDA", model: "Civic" }),
      makeNativeRow(7, { year: 2021, make: "HONDA", model: "Civic" }),
      makeNativeRow(8, { year: 2022, make: "HONDA", model: "Civic" }),
      makeNativeRow(9, { year: null, make: "FORD", model: "F150" }),
      makeNativeRow(10, { year: 1850, make: "CHEVROLET", model: "IMPALA" }),
    ];

    const apiRows: FakeApiMatch[] = [];

    for (let i = 1; i <= 8; i += 1) {
      apiRows.push({
        stock: makeStock(i),
        year: 2014 + i,
        vin: makeVin(i),
        make: "HONDA",
        model: "Civic",
      });
    }

    apiRows.push(
      { stock: makeStock(9), year: 2014, vin: makeVin(9), make: "FORD", model: "F150" },
      { stock: makeStock(10), year: 1999, vin: makeVin(10), make: "CHEVROLET", model: "IMPALA" },
    );

    const priorImpala = makePriorVehicle(JOLIET_YARD, 10, {
      year: 1999,
      make: "Chevrolet",
      model: "IMPALA",
    });

    const queries: VinplusSearchQuery[] = [];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording: baseJolietRecording("vinplus-null-oor-fallback"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "joliet_upullit",
          vendorName: "Joliet U-Pull-It",
          rows: apiRows,
          recordedQueries: queries,
        }),
        priorState: {
          priorCountsByYard: new Map([[JOLIET_YARD.code, 1]]),
          priorVehiclesByYard: new Map([[JOLIET_YARD.code, [priorImpala]]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    // Verify fallback queries ran in addition to [1886..2100].
    expect(queries).toContainEqual({ yearMin: 1886, yearMax: 2100, make: null, model: null });
    expect(queries).toContainEqual({ yearMin: null, yearMax: null, make: "FORD", model: "F150" });
    expect(queries).toContainEqual({
      yearMin: null,
      yearMax: null,
      make: "CHEVROLET",
      model: "IMPALA",
    });

    // Null-year row fetched API VIN and rejected with partialVin context; out-of-range year conflict kept prior Impala.
    expect(
      result.rejectedDetails.some(
        (r) => r.context?.stockNumber === makeStock(9) && r.context?.partialVin === makeVin(9),
      ),
    ).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.keptVehicles.map((k) => k.vin)).toEqual([makeVin(10)]);
    }
  });

  test("API-only source plans bins from priorRun (with adaptive split on growth) vs cold-start wide [1886..2100] split", async () => {
    const apiOnlyYard: YardDefinition = {
      ...JOLIET_YARD,
      code: "ryans",
      name: "Ryans Pick-a-Part",
      service: YardService.resolve("vinplus", "ryans"),
    };

    const apiOnlySource = createVinplusApiOnlySource({
      source: "vinplus",
      baseUrl: VINPLUS_APP_ORIGIN,
      yards: [
        {
          yard: apiOnlyYard,
          operatorId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          stockPattern: /^J\d{5}$/u,
        },
      ],
    });

    const apiRows: FakeApiMatch[] = [];
    const priorVehicles: CensusVehicle[] = [];
    let idx = 1;

    // 2000..2004: 20 cars/year (100 total; prior had 15/year = 75 -> fits 1 bin, but growth to 100 triggers bisect!).
    for (let y = 2000; y <= 2004; y += 1) {
      for (let k = 0; k < 20; k += 1) {
        apiRows.push({
          stock: makeStock(idx),
          year: y,
          vin: makeVin(idx),
          make: "HONDA",
          model: "Civic",
        });

        if (k < 15) {
          priorVehicles.push(
            makePriorVehicle(apiOnlyYard, idx, { source: "vinplus", year: y, make: "Honda" }),
          );
        }

        idx += 1;
      }
    }

    // 2013: 105 cars across 3 makes (35 each) -> single-year >= 100 triggers make split!
    for (const make of ["CHEVROLET", "FORD", "TOYOTA"] as const) {
      for (let k = 0; k < 35; k += 1) {
        apiRows.push({
          stock: makeStock(idx),
          year: 2013,
          vin: makeVin(idx),
          make,
          model: "Sedan",
        });
        priorVehicles.push(
          makePriorVehicle(apiOnlyYard, idx, { source: "vinplus", year: 2013, make }),
        );
        idx += 1;
      }
    }

    // 2015..2018: 15 cars/year (60 total) -> 1 clean bin.
    for (let y = 2015; y <= 2018; y += 1) {
      for (let k = 0; k < 15; k += 1) {
        apiRows.push({
          stock: makeStock(idx),
          year: y,
          vin: makeVin(idx),
          make: "NISSAN",
          model: "Altima",
        });
        priorVehicles.push(
          makePriorVehicle(apiOnlyYard, idx, { source: "vinplus", year: y, make: "Nissan" }),
        );
        idx += 1;
      }
    }

    const baseRecording = (runId: string): RecordedRun => ({
      source: "vinplus",
      day: DAY,
      runId,
      pages: [
        pageEntry(
          `${VINPLUS_API}/api/yard-info/ryans_pick_a_part`,
          makeYardInfoJson({ yardId: "ryans_pick_a_part" }),
        ),
      ],
    });

    const withPriorQueries: VinplusSearchQuery[] = [];

    const withPriorRes = await Effect.runPromise(
      replayRecordedRun({
        definition: apiOnlySource,
        recording: baseRecording("api-only-with-prior"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          rows: apiRows,
          recordedQueries: withPriorQueries,
        }),
        priorState: {
          priorCountsByYard: new Map([[apiOnlyYard.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[apiOnlyYard.code, priorVehicles]]),
        },
      }),
    );

    const coldQueries: VinplusSearchQuery[] = [];

    const coldRes = await Effect.runPromise(
      replayRecordedRun({
        definition: apiOnlySource,
        recording: baseRecording("api-only-cold-start"),
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          rows: apiRows,
          recordedQueries: coldQueries,
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(withPriorRes.finalOutcome)).toBe(true);
    expect(ChunkRunOutcome.$is("Complete")(coldRes.finalOutcome)).toBe(true);

    const priorVins = [...new Set(withPriorRes.vehicles.map((e) => e.vehicle.vin))].sort();
    const coldVins = [...new Set(coldRes.vehicles.map((e) => e.vehicle.vin))].sort();

    expect(priorVins).toHaveLength(265);
    expect(coldVins).toEqual(priorVins);

    // Cold start begins wide at [1886..2100] and bisects; with prior starts packed and uses fewer requests.
    expect(coldQueries[0]).toEqual({ yearMin: 1886, yearMax: 2100, make: null, model: null });
    expect(withPriorQueries[0]).toEqual({ yearMin: 1886, yearMax: 2012, make: null, model: null });
    expect(withPriorQueries.length).toBeLessThan(coldQueries.length);
  });

  test("API-only capped single year finds rare hidden makes (ISUZU, SAAB) in rows 101+ even when absent from priorRun", async () => {
    const apiOnlyYard: YardDefinition = {
      ...JOLIET_YARD,
      code: "ryans",
      name: "Ryans Pick-a-Part",
      service: YardService.resolve("vinplus", "ryans"),
    };

    const secondYard: YardDefinition = {
      ...JOLIET_YARD,
      code: "killeen",
      name: "195 Used Auto Parts",
      service: YardService.resolve("vinplus", "killeen"),
    };

    const apiOnlySource = createVinplusApiOnlySource({
      source: "vinplus",
      baseUrl: VINPLUS_APP_ORIGIN,
      yards: [
        {
          yard: apiOnlyYard,
          operatorId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          stockPattern: /^J\d{5}$/u,
        },
      ],
    });

    const apiRows: FakeApiMatch[] = [];

    // Rows 1..100 in 2013 are strictly FORD and CHEVROLET, saturating the silent 100-row cap.
    for (let i = 1; i <= 50; i += 1) {
      apiRows.push({
        stock: makeStock(i),
        year: 2013,
        vin: makeVin(i),
        make: "FORD",
        model: "ESCAPE",
      });
    }

    for (let i = 51; i <= 100; i += 1) {
      apiRows.push({
        stock: makeStock(i),
        year: 2013,
        vin: makeVin(i),
        make: "CHEVROLET",
        model: "MALIBU",
      });
    }

    // Rows 101..104 sit strictly behind the 100-row cap:
    // - ISUZU & SAAB: NOT in priorRun at all (found via curated VinPlus-group make catalog)
    // - CUSTOMMAKE: only seen at this yard in another year (2009) in priorRun
    // - SISTERMAKE: only seen at another yard in priorRun
    apiRows.push(
      { stock: makeStock(101), year: 2013, vin: makeVin(101), make: "ISUZU", model: "RODEO" },
      { stock: makeStock(102), year: 2013, vin: makeVin(102), make: "SAAB", model: "9-3" },
      { stock: makeStock(103), year: 2013, vin: makeVin(103), make: "CUSTOMMAKE", model: "ALPHA" },
      { stock: makeStock(104), year: 2013, vin: makeVin(104), make: "SISTERMAKE", model: "BETA" },
    );

    const recording: RecordedRun = {
      source: "vinplus",
      day: DAY,
      runId: "api-only-rare-hidden-makes",
      pages: [
        pageEntry(
          `${VINPLUS_API}/api/yard-info/ryans_pick_a_part`,
          makeYardInfoJson({ yardId: "ryans_pick_a_part" }),
        ),
      ],
    };

    // 1. Cold start (empty priorRun): ISUZU and SAAB MUST still be found and published.
    const coldRes = await Effect.runPromise(
      replayRecordedRun({
        definition: apiOnlySource,
        recording,
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          rows: apiRows.slice(0, 102),
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(coldRes.finalOutcome)).toBe(true);
    const coldVins = new Set(coldRes.vehicles.map((e) => e.vehicle.vin));
    expect(coldVins.size).toBe(102);
    expect(coldVins.has(makeVin(101))).toBe(true);
    expect(coldVins.has(makeVin(102))).toBe(true);

    // 2. With priorRun containing CUSTOMMAKE in a different year (2009) and SISTERMAKE on another yard:
    //    all 104 vehicles (including ISUZU, SAAB, CUSTOMMAKE, SISTERMAKE) MUST be found and published.
    const queries: VinplusSearchQuery[] = [];

    const warmRes = await Effect.runPromise(
      replayRecordedRun({
        definition: apiOnlySource,
        recording,
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          rows: apiRows,
          recordedQueries: queries,
        }),
        priorState: {
          priorCountsByYard: new Map([[apiOnlyYard.code, 1]]),
          priorVehiclesByYard: new Map([
            [
              apiOnlyYard.code,
              [
                makePriorVehicle(apiOnlyYard, 900, {
                  source: "vinplus",
                  year: 2009,
                  make: "CUSTOMMAKE",
                  model: "ALPHA",
                }),
              ],
            ],
            [
              secondYard.code,
              [
                makePriorVehicle(secondYard, 901, {
                  source: "vinplus",
                  year: 2010,
                  make: "SISTERMAKE",
                  model: "BETA",
                }),
              ],
            ],
          ]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(warmRes.finalOutcome)).toBe(true);
    const warmVins = new Set(warmRes.vehicles.map((e) => e.vehicle.vin));
    expect(warmVins.size).toBe(104);
    expect(warmVins.has(makeVin(101))).toBe(true);
    expect(warmVins.has(makeVin(102))).toBe(true);
    expect(warmVins.has(makeVin(103))).toBe(true);
    expect(warmVins.has(makeVin(104))).toBe(true);
    expect(queries.some((q) => q.yearMin === 2013 && q.make === "ISUZU")).toBe(true);
    expect(queries.some((q) => q.yearMin === 2013 && q.make === "SAAB")).toBe(true);
  });

  test("API-only capped (year, make) finds a rare hidden model (FORD FLEX) in row 101 even when absent from priorRun", async () => {
    const apiOnlyYard: YardDefinition = {
      ...JOLIET_YARD,
      code: "ryans",
      name: "Ryans Pick-a-Part",
      service: YardService.resolve("vinplus", "ryans"),
    };

    const apiOnlySource = createVinplusApiOnlySource({
      source: "vinplus",
      baseUrl: VINPLUS_APP_ORIGIN,
      yards: [
        {
          yard: apiOnlyYard,
          operatorId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          stockPattern: /^J\d{5}$/u,
        },
      ],
    });

    const apiRows: FakeApiMatch[] = [];

    for (let i = 1; i <= 55; i += 1) {
      apiRows.push({
        stock: makeStock(i),
        year: 2013,
        vin: makeVin(i),
        make: "FORD",
        model: "F-150",
      });
    }

    for (let i = 56; i <= 100; i += 1) {
      apiRows.push({
        stock: makeStock(i),
        year: 2013,
        vin: makeVin(i),
        make: "FORD",
        model: "ESCAPE",
      });
    }

    // Row 101: rare FORD FLEX hidden behind the 100 F-150/ESCAPE rows, not in priorRun!
    apiRows.push({
      stock: makeStock(101),
      year: 2013,
      vin: makeVin(101),
      make: "FORD",
      model: "FLEX",
    });

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: apiOnlySource,
        recording: {
          source: "vinplus",
          day: DAY,
          runId: "api-only-rare-hidden-model",
          pages: [
            pageEntry(
              `${VINPLUS_API}/api/yard-info/ryans_pick_a_part`,
              makeYardInfoJson({ yardId: "ryans_pick_a_part" }),
            ),
          ],
        },
        wrapFetch: createFakeVinplusSearchWrapper({
          yardId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          rows: apiRows,
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    const vins = new Set(result.vehicles.map((e) => e.vehicle.vin));
    expect(vins.size).toBe(101);
    expect(vins.has(makeVin(101))).toBe(true);
  });

  test("defers and resumes cleanly on a transient HTTP 500 from /searchVehicleHttp without losing the yard", async () => {
    const apiOnlyYard: YardDefinition = {
      ...JOLIET_YARD,
      code: "ryans",
      name: "Ryans Pick-a-Part",
      service: YardService.resolve("vinplus", "ryans"),
    };

    const apiOnlySource = createVinplusApiOnlySource({
      source: "vinplus",
      baseUrl: VINPLUS_APP_ORIGIN,
      yards: [
        {
          yard: apiOnlyYard,
          operatorId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          stockPattern: /^J\d{5}$/u,
        },
      ],
    });

    const apiRows: FakeApiMatch[] = [
      { stock: makeStock(1), year: 2014, vin: makeVin(1), make: "FORD", model: "FOCUS" },
      { stock: makeStock(2), year: 2015, vin: makeVin(2), make: "HONDA", model: "CIVIC" },
    ];

    const fakeSearch = createFakeVinplusSearchWrapper({
      yardId: "ryans_pick_a_part",
      vendorName: "Ryans Pick-a-Part",
      rows: apiRows,
    });

    let searchAttempts = 0;

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: apiOnlySource,
        recording: {
          source: "vinplus",
          day: DAY,
          runId: "vinplus-search-500-defer",
          pages: [
            pageEntry(
              `${VINPLUS_API}/api/yard-info/ryans_pick_a_part`,
              makeYardInfoJson({ yardId: "ryans_pick_a_part" }),
            ),
          ],
        },
        wrapFetch: (baseFetch) => {
          const withSearch = fakeSearch(baseFetch);

          return async (reqUrl, init) => {
            const url = reqUrl instanceof URL ? reqUrl.href : reqUrl;

            if (url === VINPLUS_SEARCH_URL) {
              searchAttempts += 1;

              if (searchAttempts === 1) {
                return new Response("Internal Server Error", {
                  status: 500,
                  headers: { "content-type": "text/plain" },
                });
              }
            }

            return withSearch(reqUrl, init);
          };
        },
      }),
    );

    expect(searchAttempts).toBe(2);
    expect(result.deferCount).toBe(1);
    expect(result.retryLaterCount).toBe(0);
    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      const outcome = result.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }

    expect(result.vehicles.map((e) => e.vehicle.vin).sort()).toEqual([makeVin(1), makeVin(2)]);

    // Persistent HTTP 500 on one yard caps deferrals at maxAttemptsPerPage and still accepts healthy yards.
    const secondYard: YardDefinition = {
      ...JOLIET_YARD,
      code: "killeen",
      name: "195 Used Auto Parts",
      service: YardService.resolve("vinplus", "killeen"),
    };

    const twoYardSource = createVinplusApiOnlySource({
      source: "vinplus",
      baseUrl: VINPLUS_APP_ORIGIN,
      yards: [
        {
          yard: apiOnlyYard,
          operatorId: "ryans_pick_a_part",
          vendorName: "Ryans Pick-a-Part",
          stockPattern: /^J\d{5}$/u,
        },
        {
          yard: secondYard,
          operatorId: "killeen_195",
          vendorName: "195 Used Auto Parts",
          stockPattern: /^J\d{5}$/u,
        },
      ],
    });

    const killeenSearch = createFakeVinplusSearchWrapper({
      yardId: "killeen_195",
      vendorName: "195 Used Auto Parts",
      rows: [{ stock: makeStock(3), year: 2016, vin: makeVin(3), make: "TOYOTA", model: "CAMRY" }],
    });

    let ryans500Attempts = 0;

    const persistentRes = await Effect.runPromise(
      replayRecordedRun({
        definition: twoYardSource,
        recording: {
          source: "vinplus",
          day: DAY,
          runId: "vinplus-search-500-persistent",
          pages: [
            pageEntry(
              `${VINPLUS_API}/api/yard-info/ryans_pick_a_part`,
              makeYardInfoJson({ yardId: "ryans_pick_a_part" }),
            ),
            pageEntry(
              `${VINPLUS_API}/api/yard-info/killeen_195`,
              makeYardInfoJson({ yardId: "killeen_195" }),
            ),
          ],
        },
        wrapFetch: (baseFetch) => {
          const withKilleen = killeenSearch(baseFetch);

          return async (reqUrl, init) => {
            const url = reqUrl instanceof URL ? reqUrl.href : reqUrl;

            if (url === VINPLUS_SEARCH_URL) {
              const reqBody = decodeFakeSearchRequest(String(init?.body ?? "{}"));

              if (reqBody.yard_id === "ryans_pick_a_part") {
                ryans500Attempts += 1;

                return new Response("Internal Server Error", {
                  status: 500,
                  headers: { "content-type": "text/plain" },
                });
              }
            }

            return withKilleen(reqUrl, init);
          };
        },
      }),
    );

    expect(ryans500Attempts).toBe(3);
    expect(persistentRes.deferCount).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(persistentRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(persistentRes.finalOutcome)) {
      const byCode = new Map(
        persistentRes.finalOutcome.outcomes.map((o) => [
          VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code,
          o,
        ]),
      );

      const rOut = byCode.get("ryans");
      const kOut = byCode.get("killeen");
      expect(rOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(rOut)).toBe(true);

      if (rOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(rOut)) {
        expect(rOut.reason).toBe("transport-blocked");
      }

      expect(kOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(kOut)).toBe(true);
    }

    expect(persistentRes.vehicles.map((e) => e.vehicle.vin)).toEqual([makeVin(3)]);
  });

  test.each([
    ["5-minute 429 window without Retry-After", 5 * 60_000, null, 5],
    ["55-minute 429 window with Retry-After: 3600", 55 * 60_000, "3600", 4],
  ] as const)(
    "recovers all 3 VinPlus yards across a sustained %s starting mid-run",
    async (_label, windowMs, retryAfterHeader, minDefers) => {
      const yard1: YardDefinition = {
        ...JOLIET_YARD,
        code: "ryans",
        name: "Ryans Pick-a-Part",
        service: YardService.resolve("vinplus", "ryans"),
      };

      const yard2: YardDefinition = {
        ...JOLIET_YARD,
        code: "killeen",
        name: "195 Used Auto Parts",
        service: YardService.resolve("vinplus", "killeen"),
      };

      const yard3: YardDefinition = {
        ...JOLIET_YARD,
        code: "lubbock",
        name: "Lubbock Pick-A-Part",
        service: YardService.resolve("vinplus", "lubbock"),
      };

      const threeYardSource = createVinplusApiOnlySource({
        source: "vinplus",
        baseUrl: VINPLUS_APP_ORIGIN,
        yards: [
          {
            yard: yard1,
            operatorId: "ryans_pick_a_part",
            vendorName: "Ryans Pick-a-Part",
            stockPattern: /^J\d{5}$/u,
          },
          {
            yard: yard2,
            operatorId: "killeen_195",
            vendorName: "195 Used Auto Parts",
            stockPattern: /^J\d{5}$/u,
          },
          {
            yard: yard3,
            operatorId: "lubbock_pap",
            vendorName: "Lubbock Pick-A-Part",
            stockPattern: /^J\d{5}$/u,
          },
        ],
      });

      const yardInfoByOperator = new Map<string, string>([
        ["ryans_pick_a_part", makeYardInfoJson({ yardId: "ryans_pick_a_part" })],
        ["killeen_195", makeYardInfoJson({ yardId: "killeen_195" })],
        ["lubbock_pap", makeYardInfoJson({ yardId: "lubbock_pap" })],
      ]);

      const matchesByOperator = new Map<string, readonly FakeApiMatch[]>([
        [
          "ryans_pick_a_part",
          [{ stock: makeStock(1), year: 2014, vin: makeVin(1), make: "FORD", model: "FOCUS" }],
        ],
        [
          "killeen_195",
          [{ stock: makeStock(2), year: 2015, vin: makeVin(2), make: "HONDA", model: "CIVIC" }],
        ],
        [
          "lubbock_pap",
          [{ stock: makeStock(3), year: 2016, vin: makeVin(3), make: "TOYOTA", model: "CAMRY" }],
        ],
      ]);

      const vendorByOperator = new Map<string, string>([
        ["ryans_pick_a_part", "Ryans Pick-a-Part"],
        ["killeen_195", "195 Used Auto Parts"],
        ["lubbock_pap", "Lubbock Pick-A-Part"],
      ]);

      let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
      let successfulSearches = 0;
      let rateLimitUntilMs: number | null = null;
      let rateLimitedCount = 0;

      const http = createHttpTransportAdapter(async (reqUrl, init) => {
        const url = reqUrl instanceof URL ? reqUrl.href : reqUrl;

        if (url.startsWith(`${VINPLUS_API}/api/yard-info/`)) {
          const operatorId = url.slice(`${VINPLUS_API}/api/yard-info/`.length);
          const body = yardInfoByOperator.get(operatorId);

          if (body === undefined) {
            return new Response("Not Found", { status: 404 });
          }

          return new Response(body, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (url === VINPLUS_SEARCH_URL) {
          if (rateLimitUntilMs !== null && clockMs < rateLimitUntilMs) {
            rateLimitedCount += 1;

            return new Response("Too Many Requests", {
              status: 429,
              headers:
                retryAfterHeader !== null
                  ? { "retry-after": retryAfterHeader, "content-type": "text/plain" }
                  : { "content-type": "text/plain" },
            });
          }

          const reqBody = decodeFakeSearchRequest(String(init?.body ?? "{}"));
          const yardId = reqBody.yard_id ?? "";
          const rows = matchesByOperator.get(yardId) ?? [];
          const vendorName = vendorByOperator.get(yardId) ?? "Unknown";

          successfulSearches += 1;

          if (successfulSearches === 1) {
            rateLimitUntilMs = clockMs + windowMs;
          }

          return new Response(
            JSON.stringify({
              success: true,
              match_count: rows.length,
              matches: rows.map((r) => ({
                stock: r.stock,
                year: r.year,
                yardLocation: vendorName,
                sourceSystem: "crush",
                vin: r.vin,
                make: r.make,
                model: r.model,
                dateAdded: "2026-12-26T09:00:00.000",
                imageUrl: null,
              })),
              search_criteria: {
                yard_id: reqBody.yard_id,
                year_min: reqBody.year_min,
                year_max: reqBody.year_max,
                make: reqBody.make,
                model: reqBody.model,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response("Unexpected URL", { status: 404 });
      });

      const partStore = createInMemoryPartStore();

      const transports: TransportRegistry = {
        adapters: new Map<TransportKind, TransportAdapter>([
          ["proxy", { ...http, kind: "proxy", name: "test-proxy" }],
          ["http", http],
        ]),
      };

      let cursor: EngineCursorEnvelope | null = null;
      let deferCount = 0;
      let finalOutcome: ChunkRunOutcome | null = null;

      for (let step = 0; step < 20; step += 1) {
        const out: ChunkRunOutcome = await Effect.runPromise(
          runEngineChunk({
            definition: threeYardSource,
            day: DAY,
            runId: `vinplus-sustained-429-${windowMs}`,
            cursor,
            partStore,
            transports,
            now: () => clockMs,
            sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
          }),
        );

        if (ChunkRunOutcome.$is("Defer")(out)) {
          deferCount += 1;
          clockMs += out.deferMs;
          cursor = out.cursor;
          continue;
        }

        if (ChunkRunOutcome.$is("Continue")(out)) {
          cursor = out.cursor;
          continue;
        }

        finalOutcome = out;
        break;
      }

      expect(rateLimitedCount).toBeGreaterThanOrEqual(minDefers);
      expect(deferCount).toBeGreaterThanOrEqual(minDefers);
      expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

      if (finalOutcome === null || !ChunkRunOutcome.$is("Complete")(finalOutcome)) return;

      expect(finalOutcome.outcomes).toHaveLength(3);

      for (const outcome of finalOutcome.outcomes) {
        expect(VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
      }

      const published = (
        await Effect.runPromise(
          Effect.forEach(finalOutcome.vehicleParts, (ref) =>
            EngineProgress.readVehiclePart(partStore, ref),
          ),
        )
      ).flat();

      expect(published.map((e) => e.vehicle.vin).sort()).toEqual([
        makeVin(1),
        makeVin(2),
        makeVin(3),
      ]);
    },
  );
});
