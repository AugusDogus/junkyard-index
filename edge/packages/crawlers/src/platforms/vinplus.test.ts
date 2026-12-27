import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import {
  YardService,
  type CensusVehicle,
  type IngestionDay,
  type YardDefinition,
} from "../engine/public.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../engine/replay.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import {
  VINPLUS_API,
  VINPLUS_APP_ORIGIN,
  VINPLUS_SEARCH_URL,
  createVinplusTwoListSource,
  vinplusApiHeaders,
  type VinplusNativeRow,
} from "./vinplus.ts";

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

function makeAppHtml(): string {
  return [
    "<!doctype html><html><body><script>",
    `var CLOUD_RUN_URL = '${VINPLUS_API}';`,
    "fetch(CLOUD_RUN_URL + '/api/yard-info/' + yardSlug.replace(/-/g, '_'));",
    "</script></body></html>",
  ].join("");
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

function makeSearchEntry(input: {
  readonly yardId: string;
  readonly vendorName: string;
  readonly make: string;
  readonly model: string;
  readonly matches: readonly {
    readonly stock: string;
    readonly year: number;
    readonly vin: string | null;
    readonly make?: string;
    readonly model?: string;
    readonly daysInYard?: number;
    readonly demoOffsetSeconds?: number | null;
  }[];
}): RecordedPageEntry {
  const requestBody = JSON.stringify({
    yard_id: input.yardId,
    year_min: null,
    year_max: null,
    make: input.make,
    model: input.model,
    language: "en",
    location_id: null,
  });

  const bodyText = JSON.stringify({
    success: true,
    match_count: input.matches.length,
    matches: input.matches.map((m) => ({
      stock: m.stock,
      year: m.year,
      yardLocation: input.vendorName,
      sourceSystem: "crush",
      vin: m.vin,
      make: m.make ?? input.make,
      model: m.model ?? input.model,
      daysInYard: m.daysInYard ?? 5,
      demo_offset_seconds: m.demoOffsetSeconds ?? null,
    })),
    search_criteria: {
      yard_id: input.yardId,
      year_min: null,
      year_max: null,
      make: input.make,
      model: input.model,
    },
  });

  return pageEntry(VINPLUS_SEARCH_URL, bodyText, {
    method: "POST",
    requestBody,
    contentType: "application/json",
  });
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

describe("VinPlus shared platform module", () => {
  test("Joliet Dec 27 lag case (~1,360 confirmed, 45 HTML-only waiting for VIN, 43 API-only marked missing) publishes instead of holding at 5%", async () => {
    const confirmedCount = 1360;
    const waitingCount = 45;
    const apiOnlyCount = 43;

    const nativeRows: VinplusNativeRow[] = [];

    // 1..1360: present on both native roster and VinPlus API (split across 2 models for bookends).
    for (let i = 1; i <= confirmedCount; i += 1) {
      nativeRows.push(makeNativeRow(i, { model: i <= 680 ? "Accord" : "Civic" }));
    }

    // 1361..1405: 45 new arrivals on native HTML roster, not yet in VinPlus API (no VIN yet).
    for (let i = confirmedCount + 1; i <= confirmedCount + waitingCount; i += 1) {
      nativeRows.push(makeNativeRow(i, { model: "Civic" }));
    }

    const accordMatches = [];

    for (let i = 1; i <= 680; i += 1) {
      accordMatches.push({ stock: makeStock(i), year: 2015, vin: makeVin(i) });
    }

    const civicMatches = [];

    for (let i = 681; i <= confirmedCount; i += 1) {
      civicMatches.push({ stock: makeStock(i), year: 2015, vin: makeVin(i) });
    }

    // 2001..2043: 43 vehicles still returned by VinPlus API, but removed from native yard roster.
    const priorVehicles: CensusVehicle[] = [];

    for (let i = 1; i <= confirmedCount; i += 1) {
      priorVehicles.push(
        makePriorVehicle(JOLIET_YARD, i, { model: i <= 680 ? "Accord" : "Civic" }),
      );
    }

    for (let i = 2001; i < 2001 + apiOnlyCount; i += 1) {
      civicMatches.push({ stock: makeStock(i), year: 2015, vin: makeVin(i) });
      priorVehicles.push(makePriorVehicle(JOLIET_YARD, i, { model: "Civic" }));
    }

    const accordOpening = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "HONDA",
      model: "Accord",
      matches: accordMatches,
    });

    const civicOpening = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "HONDA",
      model: "Civic",
      matches: civicMatches,
    });

    // Bookend closing reads (incrementing daysInYard must not cause drift).
    const accordClosing = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "HONDA",
      model: "Accord",
      matches: accordMatches.map((m) => ({ ...m, daysInYard: 6 })),
    });

    const civicClosing = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "HONDA",
      model: "Civic",
      matches: civicMatches.map((m) => ({ ...m, daysInYard: 6 })),
    });

    const recording: RecordedRun = {
      source: "joliet",
      day: DAY,
      runId: "joliet-lag-case",
      pages: [
        pageEntry(`${VINPLUS_APP_ORIGIN}/parts/joliet`, makeAppHtml(), {
          contentType: "text/html",
        }),
        pageEntry(
          `${VINPLUS_API}/api/yard-info/joliet_upullit`,
          makeYardInfoJson({ yardId: "joliet_upullit" }),
        ),
        pageEntry("https://joliet.example/inventory", "<html><body>ok</body></html>", {
          contentType: "text/html",
        }),
        accordOpening,
        civicOpening,
        accordClosing,
        civicClosing,
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording,
        priorState: {
          priorCountsByYard: new Map([[JOLIET_YARD.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[JOLIET_YARD.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome).toBeDefined();
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome === undefined || !VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) return;

    // 88 total disagreements (~6.3%) would have tripped a 5% per-source threshold,
    // but unsettled share is only 45 / 1405 (~3.2%), well under the 30% hold.
    expect(outcome.observedCount).toBe(confirmedCount);
    expect(outcome.waitingForVinCount).toBe(waitingCount);
    expect(outcome.enrichmentOnlyDroppedCount).toBe(apiOnlyCount);
    expect(outcome.confirmedFromPriorRoster).toBe(0);
    expect(outcome.keptVehicles).toHaveLength(0);
    expect(outcome.provedGoneVins).toHaveLength(apiOnlyCount);
    expect(result.vehicles).toHaveLength(confirmedCount);
  });

  test("asymmetric two-list join confirms prior roster cars when YMM agrees, rejects YMM mismatch, and keeps conflicts", async () => {
    // 1..8: agreed on both lists.
    // 9: roster-only, already in priorRun with agreeing YMM -> confirmed present today with prior VIN.
    // 10: roster-only, stock in priorRun but different model -> NOT stamped with old VIN, waitingForVin=1.
    // 11: roster-only, brand new (no prior) -> waitingForVin=1.
    // 12: year conflict between native (2016) and API (2015), exists in priorRun -> kept in keptVehicles.
    // 13: API-only (removed from yard roster), exists in priorRun -> provedGoneVins (72h missing).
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

    const civicMatches = [];

    for (let i = 1; i <= 8; i += 1) {
      civicMatches.push({ stock: makeStock(i), year: 2015, vin: makeVin(i) });
    }

    // Stock 12: API says 2015 while native says 2016 (conflict).
    civicMatches.push({ stock: makeStock(12), year: 2015, vin: makeVin(12) });
    // Stock 13: only in API (gone from yard's own roster).
    civicMatches.push({ stock: makeStock(13), year: 2015, vin: makeVin(13) });

    const crvOpening = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "HONDA",
      model: "CR-V",
      matches: [],
    });

    const civicOpening = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "HONDA",
      model: "Civic",
      matches: civicMatches,
    });

    const recording: RecordedRun = {
      source: "joliet",
      day: DAY,
      runId: "vinplus-join-rules",
      pages: [
        pageEntry(`${VINPLUS_APP_ORIGIN}/parts/joliet`, makeAppHtml(), {
          contentType: "text/html",
        }),
        pageEntry(
          `${VINPLUS_API}/api/yard-info/joliet_upullit`,
          makeYardInfoJson({ yardId: "joliet_upullit" }),
        ),
        pageEntry("https://joliet.example/inventory", "<html><body>ok</body></html>", {
          contentType: "text/html",
        }),
        crvOpening,
        civicOpening,
        crvOpening,
        civicOpening,
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording,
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

    // 8 agreed + 1 confirmed from prior roster (stock 9) = 9 published.
    expect(outcome.observedCount).toBe(9);
    expect(outcome.confirmedFromPriorRoster).toBe(1);
    // Stock 10 (YMM mismatch vs prior) + stock 11 (new without VIN) = 2 waiting.
    expect(outcome.waitingForVinCount).toBe(2);
    // Stock 13 (API-only) = 1 dropped, proved gone.
    expect(outcome.enrichmentOnlyDroppedCount).toBe(1);
    expect(outcome.provedGoneVins).toContain(makeVin(13));
    // Stock 12 (year conflict) = kept with its prior last-checked date.
    expect(outcome.keptVehicles.map((k) => k.vin)).toEqual([makeVin(12)]);
    expect(outcome.keptVehicles[0]?.source).toBe("two-list-conflict");
    // Published VINs contain stock 9's prior VIN and do NOT contain stock 10 or stock 13.
    const publishedVins = new Set(result.vehicles.map((v) => v.vehicle.vin));
    expect(publishedVins.has(makeVin(9))).toBe(true);
    expect(publishedVins.has(makeVin(10))).toBe(false);
    expect(publishedVins.has(makeVin(13))).toBe(false);
  });

  test("holds yard when conflicts + waiting-for-VIN exceed 30% unsettled cap", async () => {
    // 6 agreed + 4 waiting for VIN = 40% unsettled (> 30% hold).
    const nativeRows: VinplusNativeRow[] = [];

    for (let i = 1; i <= 10; i += 1) nativeRows.push(makeNativeRow(i));

    const matches = [];

    for (let i = 1; i <= 6; i += 1) {
      matches.push({ stock: makeStock(i), year: 2015, vin: makeVin(i) });
    }

    const search = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "HONDA",
      model: "Civic",
      matches,
    });

    const recording: RecordedRun = {
      source: "joliet",
      day: DAY,
      runId: "vinplus-over-30-hold",
      pages: [
        pageEntry(`${VINPLUS_APP_ORIGIN}/parts/joliet`, makeAppHtml(), {
          contentType: "text/html",
        }),
        pageEntry(
          `${VINPLUS_API}/api/yard-info/joliet_upullit`,
          makeYardInfoJson({ yardId: "joliet_upullit" }),
        ),
        pageEntry("https://joliet.example/inventory", "<html><body>ok</body></html>", {
          contentType: "text/html",
        }),
        search,
        search,
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording,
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

    const civicSearch = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "HONDA",
      model: "Civic",
      matches: [{ stock: makeStock(1), year: 2015, vin: makeVin(1) }],
    });

    const malibuSearch = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "CHEVROLET",
      model: "MALIBU",
      matches: [{ stock: makeStock(2), year: 2007, vin: "1G1ZS58FX7F15381" }],
    });

    const recording: RecordedRun = {
      source: "joliet",
      day: DAY,
      runId: "vinplus-bad-row-context",
      pages: [
        pageEntry(
          `${VINPLUS_API}/api/yard-info/joliet_upullit`,
          makeYardInfoJson({ yardId: "joliet_upullit" }),
        ),
        pageEntry("https://joliet.example/inventory", "<html><body>ok</body></html>", {
          contentType: "text/html",
        }),
        malibuSearch,
        civicSearch,
        malibuSearch,
        civicSearch,
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording,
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
    const matches = [];

    for (let i = 1; i <= 8; i += 1) {
      nativeRows.push(makeNativeRow(i));
      matches.push({ stock: makeStock(i), year: 2015, vin: makeVin(i), demoOffsetSeconds: null });
    }

    nativeRows.push(makeNativeRow(9));
    matches.push({ stock: makeStock(9), year: 2015, vin: makeVin(9), demoOffsetSeconds: 120 });

    const search = makeSearchEntry({
      yardId: "joliet_upullit",
      vendorName: "Joliet U-Pull-It",
      make: "HONDA",
      model: "Civic",
      matches,
    });

    const recording: RecordedRun = {
      source: "joliet",
      day: DAY,
      runId: "vinplus-demo-offset",
      pages: [
        pageEntry(
          `${VINPLUS_API}/api/yard-info/joliet_upullit`,
          makeYardInfoJson({ yardId: "joliet_upullit" }),
        ),
        pageEntry("https://joliet.example/inventory", "<html><body>ok</body></html>", {
          contentType: "text/html",
        }),
        search,
        search,
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSinglePageJolietSource(nativeRows),
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    const vins = new Set(result.vehicles.map((e) => e.vehicle.vin));
    expect(vins.has(makeVin(1))).toBe(true);
    expect(vins.has(makeVin(9))).toBe(false);
    expect(result.rejectedDetails.some((d) => d.context?.stockNumber === makeStock(9))).toBe(true);
  });
});
