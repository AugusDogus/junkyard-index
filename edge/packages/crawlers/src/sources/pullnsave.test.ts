import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { PULLNSAVE_SOURCE } from "./pullnsave.ts";

const DAY: IngestionDay = "2026-12-28";
const INVENTORY_URL = "https://www.pullnsave.com/inventory/";
const SEARCH_URL = "https://app.pullnsaveapp.com/v1/Vehicles/Search";
const AJAX_URL = "https://www.pullnsave.com/wp-admin/admin-ajax.php";

const YARD_LIST_HTML = [
  '<select id="pns_yard" class="yard_search[]" multiple>',
  '  <optgroup label="All Yards"><option value="0" selected>Pull N Save - All Yards</option></optgroup>',
  '  <optgroup label="UTAH"><option value="1">Pull N Save - Salt Lake City</option><option value="6">Pull N Save - Springville</option></optgroup>',
  '  <optgroup label="ARIZONA"><option value="2">Pull N Save - Phoenix - South</option><option value="3">Pull N Save - Glendale</option><option value="4">Pull N Save - Phoenix - North</option><option value="5">Pull N Save - Gilbert</option><option value="7">Pull N Save - Tucson</option></optgroup>',
  '  <optgroup label="CALIFORNIA"><option value="9">Pull N Save - Riverside</option></optgroup>',
  "</select>",
  '<script>var pns_inventory_sf_ajax = {"nonce":"fixture-nonce"};</script>',
].join("\n");

const SINGLE_YARD_HTML = [
  '<select id="pns_yard">',
  '  <option value="0">All Yards</option>',
  '  <option value="5">Pull N Save - Gilbert</option>',
  "</select>",
  '<script>var pns_inventory_sf_ajax = {"nonce":"fixture-nonce"};</script>',
].join("\n");

const CHALLENGE_HTML =
  '<!doctype html><html><head><noscript><meta http-equiv="refresh" content="0;/.well-known/captcha/?r=%2Finventory%2F"></noscript><title>Robot Challenge Screen</title><script>const sgsubmit_url="/.well-known/sgcaptcha/?r=%2Finventory%2F";</script></head><body>Robot Challenge Screen</body></html>';

function makeValidVin(seq: number): string {
  const suffix = String(100_000 + seq).slice(-6);

  return `1G1ZB5ST0LF${suffix}`;
}

interface RawPullNSaveRow {
  readonly astStoreNumber: number;
  readonly vehicleRno: number;
  readonly storeRno: number;
  readonly stockId: string;
  readonly rcvdDtTm: string | null;
  readonly vin: string | null;
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly color: string | null;
  readonly transmissionDesc: string | null;
  readonly engineDesc: string | null;
  readonly yardRow: number | null;
}

interface AjaxDirectoryBody {
  readonly success: boolean;
  readonly data: readonly ({
    readonly astStoreNumber: number;
    readonly yardName?: string | null;
    readonly yardAddress?: string | null;
    readonly yardZip?: string | null;
  } | null)[];
}

interface ZipGeoBody {
  readonly places: readonly { readonly latitude: string; readonly longitude: string }[];
}

function makeRawRow(overrides: Partial<RawPullNSaveRow> = {}): RawPullNSaveRow {
  return {
    astStoreNumber: 5,
    vehicleRno: 44858,
    storeRno: 1,
    stockId: "STK044481-5",
    rcvdDtTm: "2026-08-20T12:30:00",
    vin: "2g1wu581769248827",
    year: 2006,
    make: "CHEVROLET",
    model: "IMPALA",
    color: "SILVER",
    transmissionDesc: null,
    engineDesc: null,
    yardRow: 50,
    ...overrides,
  };
}

function htmlPage(
  url: string,
  bodyText: string,
  status = 200,
  headers?: Readonly<Record<string, string>>,
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "pullnsave",
      day: DAY,
      runId: "pullnsave-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8", ...headers },
      },
    },
    bodyText,
  };
}

function searchPageEntry(pageNumber: number, rows: readonly RawPullNSaveRow[]): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "pullnsave",
      day: DAY,
      runId: "pullnsave-test",
      request: {
        method: "POST",
        url: SEARCH_URL,
        requestBody: JSON.stringify({ pageNumber, pageSize: 100 }),
      },
      response: {
        status: 200,
        finalUrl: SEARCH_URL,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    },
    bodyText: JSON.stringify(rows),
  };
}

function ajaxMetaEntry(
  yardNumber: number,
  body: AjaxDirectoryBody,
  status = 200,
  nonce = "fixture-nonce",
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "pullnsave",
      day: DAY,
      runId: "pullnsave-test",
      request: {
        method: "POST",
        url: AJAX_URL,
        requestBody: new URLSearchParams({
          action: "pns_get_inventory_assets",
          security: nonce,
          search_type: "0",
          yearStart: "0",
          yearEnd: "0",
          make: "",
          model: "0",
          "yard[]": String(yardNumber),
          zip: "",
          radius: "0",
        }).toString(),
      },
      response: {
        status,
        finalUrl: AJAX_URL,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    },
    bodyText: JSON.stringify(body),
  };
}

function zipGeoEntry(zip5: string, body: ZipGeoBody, status = 200): RecordedPageEntry {
  const url = `https://api.zippopotam.us/us/${zip5}`;

  return {
    envelope: {
      version: 1,
      source: "pullnsave",
      day: DAY,
      runId: "pullnsave-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": "application/json" },
      },
    },
    bodyText: JSON.stringify(body),
  };
}

function makeRecording(pages: readonly RecordedPageEntry[]): RecordedRun {
  return {
    source: "pullnsave",
    day: DAY,
    runId: "pullnsave-test",
    pages,
  };
}

describe("Pull-N-Save unified-engine source", () => {
  test("streams multi-yard pages, maps canonical fields, dedupes VINs, and excludes unlisted store 8", async () => {
    const knownStoreNumbers = [1, 2, 3, 4, 5, 6, 7, 9] as const;

    const page1Rows = Array.from({ length: 100 }, (_, i) => {
      const store = knownStoreNumbers[i % knownStoreNumbers.length] ?? 1;

      const colorsByIndex = new Map([
        [0, "GRY"],
        [1, "UNKNOWN"],
      ]);

      return makeRawRow({
        astStoreNumber: store,
        stockId: `STK${String(100_000 + i)}-${store}`,
        vin: makeValidVin(i + 1),
        year: 2005 + (i % 15),
        make: "HONDA",
        model: "CIVIC",
        color: colorsByIndex.get(i) ?? "SILVER",
        engineDesc: i === 0 ? "2.0L I4" : null,
        transmissionDesc: i === 0 ? "Automatic" : null,
        yardRow: 10 + (i % 50),
      });
    });

    const page2Rows = [
      // Duplicate VIN from page 1 should be deduplicated.
      makeRawRow({
        astStoreNumber: 1,
        stockId: "STK999998-1",
        vin: makeValidVin(1),
      }),
      // Unlisted store 8 should be excluded cleanly without rejection.
      makeRawRow({
        astStoreNumber: 8,
        stockId: "STK004686-8",
        vin: "1G6VS3388LU125931",
        year: 1990,
        make: "CADILLAC",
        model: "ALLANTE",
      }),
      // Blank stock ID should not fabricate an image URL.
      makeRawRow({
        astStoreNumber: 5,
        stockId: "   ",
        vin: "2g1wu581769248827",
        rcvdDtTm: "not-a-date",
        yardRow: null,
      }),
      // Pre-1981 serial VIN should be accepted.
      makeRawRow({
        astStoreNumber: 1,
        stockId: "STK134467-1",
        vin: "J3F835TH51041",
        year: 1973,
        make: "JEEP",
        model: "CJ5",
        color: "RED",
        yardRow: 12,
      }),
    ];

    const htmlWithOtherSelect = `<select id="makes"><option value="8">Pontiac</option></select>\n${YARD_LIST_HTML}`;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, htmlWithOtherSelect),
          searchPageEntry(1, page1Rows),
          searchPageEntry(2, page2Rows),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    expect(res.finalOutcome.outcomes).toHaveLength(8);
    expect(
      res.finalOutcome.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o)),
    ).toBe(true);
    expect(res.vehicles).toHaveLength(102);
    expect(res.rejectedDetails).toHaveLength(0);
    expect(res.vehicles.some((e) => e.vehicle.vin === "1G6VS3388LU125931")).toBe(false);

    const first = res.vehicles.find((e) => e.vehicle.vin === makeValidVin(1))?.vehicle;
    expect(first).toEqual({
      source: "pullnsave",
      vin: makeValidVin(1),
      year: 2005,
      make: "Honda",
      model: "CIVIC",
      color: "Gray",
      stockNumber: "STK100000-1",
      imageUrl: "https://app.pullnsaveapp.com/v1/Vehicles/Images/StockId/STK100000-1/OrderId/1",
      availableDate: new Date("2026-08-20T12:30:00").toISOString(),
      locationCode: "PNS-SLC",
      locationName: "Pull N Save - Salt Lake City",
      locationCity: "Salt Lake City",
      state: "Utah",
      stateAbbr: "UT",
      lat: 40.72602,
      lng: -112.03428,
      section: null,
      row: "10",
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: "2.0L I4",
      trim: null,
      transmission: "Automatic",
    });

    const unknownColor = res.vehicles.find((e) => e.vehicle.vin === makeValidVin(2))?.vehicle;
    expect(unknownColor?.color).toBeNull();

    const blankStock = res.vehicles.find((e) => e.vehicle.vin === "2G1WU581769248827")?.vehicle;
    expect(blankStock?.stockNumber).toBeNull();
    expect(blankStock?.imageUrl).toBeNull();
    expect(blankStock?.availableDate).toBeNull();
    expect(blankStock?.row).toBeNull();

    const classic = res.vehicles.find((e) => e.vehicle.vin === "J3F835TH51041")?.vehicle;
    expect(classic).toMatchObject({
      vin: "J3F835TH51041",
      year: 1973,
      make: "Jeep",
      model: "CJ5",
      locationCode: "PNS-SLC",
    });
  });

  test("accepts terminal empty page after an exact 100-row page and skips all-unlisted intermediate pages", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) =>
      makeRawRow({ astStoreNumber: 5, stockId: `STK1${i}-5`, vin: makeValidVin(i + 1) }),
    );

    const page2UnlistedOnly = Array.from({ length: 100 }, (_, i) =>
      makeRawRow({ astStoreNumber: 8, stockId: `STK8${i}-8`, vin: makeValidVin(500 + i) }),
    );

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, SINGLE_YARD_HTML),
          searchPageEntry(1, page1),
          searchPageEntry(2, page2UnlistedOnly),
          searchPageEntry(3, []),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(4);
    expect(res.vehicles).toHaveLength(100);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }
  });

  test("fails cleanly on empty page 1 or oversized page (>100 records)", async () => {
    for (const [label, rows] of [
      ["empty page 1", []],
      [
        "oversized page 1",
        Array.from({ length: 101 }, (_, i) =>
          makeRawRow({ astStoreNumber: 5, stockId: `STK${i}-5`, vin: makeValidVin(i + 1) }),
        ),
      ],
    ] as const) {
      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: PULLNSAVE_SOURCE,
          recording: makeRecording([
            htmlPage(INVENTORY_URL, SINGLE_YARD_HTML),
            searchPageEntry(1, rows),
          ]),
          maxTransientAdvances: 0,
        }),
      );

      expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome), label).toBe(true);
      expect(res.vehicles, label).toHaveLength(0);
    }
  });

  test("discovers a newly listed yard via admin-ajax + zippopotam before search page 1", async () => {
    const htmlWithStore10 = SINGLE_YARD_HTML.replace(
      "</select>",
      '<option value="10">Pull N Save - Mesa</option></select>',
    );

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, htmlWithStore10),
          ajaxMetaEntry(10, {
            success: true,
            data: [
              null,
              {
                astStoreNumber: 99,
                yardName: "Wrong Yard",
                yardAddress: "999 Other St, Tempe, AZ",
                yardZip: "85281",
              },
              {
                astStoreNumber: 10,
                yardName: "Pull N Save - Mesa",
                yardAddress: "100 Main St, Mesa, AZ",
                yardZip: "85201",
              },
            ],
          }),
          zipGeoEntry("85201", {
            places: [{ latitude: "33.43", longitude: "-111.85" }],
          }),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 5, stockId: "STK1-5", vin: makeValidVin(1) }),
            makeRawRow({ astStoreNumber: 10, stockId: "STK2-10", vin: makeValidVin(2) }),
          ]),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(4);
    expect(res.vehicles).toHaveLength(2);

    const discoveredCar = res.vehicles.find((e) => e.vehicle.locationCode === "PNS-10")?.vehicle;
    expect(discoveredCar).toMatchObject({
      vin: makeValidVin(2),
      locationCode: "PNS-10",
      locationName: "Pull N Save - Mesa",
      locationCity: "Mesa",
      state: "Arizona",
      stateAbbr: "AZ",
      lat: 33.43,
      lng: -111.85,
    });
  });

  test("isolates metadata outages for a newly listed yard without blocking known yards", async () => {
    const htmlWithStore10 = SINGLE_YARD_HTML.replace(
      "</select>",
      '<option value="10">Pull N Save - Mesa</option></select>',
    );

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, htmlWithStore10),
          ajaxMetaEntry(10, { success: false, data: [] }, 403),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 5, stockId: "STK1-5", vin: makeValidVin(1) }),
            makeRawRow({ astStoreNumber: 10, stockId: "STK2-10", vin: makeValidVin(2) }),
          ]),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.locationCode).toBe("PNS-GILBERT");
    expect(res.rejectedDetails).toHaveLength(0);
  });

  test("honors public #pns_yard removals even for known cached yards", async () => {
    const withoutSlc = YARD_LIST_HTML.replace(/<option value="1">[^<]*<\/option>/u, "");

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, withoutSlc),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 1, stockId: "STK1-1", vin: makeValidVin(1) }),
            makeRawRow({ astStoreNumber: 5, stockId: "STK2-5", vin: makeValidVin(2) }),
          ]),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.locationCode).toBe("PNS-GILBERT");
  });

  test("retries transient SiteGround bot challenge and fails cleanly on persistent challenge", async () => {
    const transient = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, CHALLENGE_HTML, 202, { "sg-captcha": "challenge" }),
          htmlPage(INVENTORY_URL, SINGLE_YARD_HTML, 200),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 5, stockId: "STK1-5", vin: makeValidVin(1) }),
          ]),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(transient.finalOutcome)).toBe(true);
    expect(transient.requestsServed).toBe(3);
    expect(transient.vehicles).toHaveLength(1);

    const persistent = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, CHALLENGE_HTML, 202, { "sg-captcha": "challenge" }),
          htmlPage(INVENTORY_URL, CHALLENGE_HTML, 202, { "sg-captcha": "challenge" }),
          htmlPage(INVENTORY_URL, CHALLENGE_HTML, 200),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(persistent.finalOutcome)).toBe(true);
    expect(persistent.requestsServed).toBe(3);
    expect(persistent.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("Failed")(persistent.finalOutcome)) {
      expect(persistent.finalOutcome.reason).toContain("SiteGround bot challenge");
    }
  });

  test.each([
    ["missing selector", YARD_LIST_HTML.replace('id="pns_yard"', 'id="different"'), 200],
    ["false ID attribute", YARD_LIST_HTML.replace('id="pns_yard"', 'data-id="pns_yard"'), 200],
    ["duplicate selector", YARD_LIST_HTML + YARD_LIST_HTML, 200],
    ["unclosed selector", YARD_LIST_HTML.replace("</select>", ""), 200],
    ["unclosed option", YARD_LIST_HTML.replace("</option>", ""), 200],
    ["empty list", YARD_LIST_HTML.replace(/<option\b[^>]*>[\s\S]*?<\/option>/gu, ""), 200],
    [
      "only All Yards",
      YARD_LIST_HTML.replace(/<option value="[1-9]"[^>]*>[\s\S]*?<\/option>/gu, ""),
      200,
    ],
    ["duplicate ID", YARD_LIST_HTML.replace('value="9"', 'value="1"'), 200],
    ["invalid ID", YARD_LIST_HTML.replace('value="9"', 'value="9oops"'), 200],
    ["missing value", YARD_LIST_HTML.replace('value="9"', 'data-value="9"'), 200],
    ["missing bootstrap", YARD_LIST_HTML.replace(/<script>[\s\S]*?<\/script>/u, ""), 200],
    ["unclosed comment", `${YARD_LIST_HTML}<!--`, 200],
    ["HTTP 206 partial response", YARD_LIST_HTML, 206],
  ] as const)(
    "fails closed before inventory requests on malformed directory (%s)",
    async (label, html, status) => {
      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: PULLNSAVE_SOURCE,
          recording: makeRecording([htmlPage(INVENTORY_URL, html, status)]),
          maxTransientAdvances: 0,
        }),
      );

      expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome), label).toBe(true);
      expect(res.requestsServed, label).toBe(1);
      expect(res.vehicles, label).toHaveLength(0);
    },
  );

  test("rejects malformed vehicles, drops departed priors, and keeps valid-VIN rejected priors", async () => {
    const liveVins = Array.from({ length: 10 }, (_, i) => makeValidVin(i + 1));
    const departedVin = makeValidVin(900);
    const rejectedValidVin = makeValidVin(901);

    const makePrior = (vin: string): CensusVehicle => ({
      source: "pullnsave",
      vin,
      year: 2012,
      make: "Honda",
      model: "CIVIC",
      color: "Silver",
      stockNumber: "STK-PRIOR",
      imageUrl: "https://app.pullnsaveapp.com/v1/Vehicles/Images/StockId/STK-PRIOR/OrderId/1",
      availableDate: "2026-08-20T12:30:00.000Z",
      locationCode: "PNS-GILBERT",
      locationName: "Pull N Save - Gilbert",
      locationCity: "Gilbert",
      state: "Arizona",
      stateAbbr: "AZ",
      lat: 33.3612596,
      lng: -111.8052413,
      section: null,
      row: "50",
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    const priorVehicles = [
      ...liveVins.map(makePrior),
      makePrior(departedVin),
      makePrior(rejectedValidVin),
    ];

    const pageRows = [
      ...liveVins.map((vin, i) => makeRawRow({ astStoreNumber: 5, stockId: `STK${i}-5`, vin })),
      // Valid VIN missing model -> rejected today, so prior car should be kept.
      makeRawRow({
        astStoreNumber: 5,
        stockId: "STK-BAD-MODEL",
        vin: rejectedValidVin,
        model: " ",
      }),
      // Invalid 16-char typo VIN -> rejected, not emitted.
      makeRawRow({
        astStoreNumber: 5,
        stockId: "STK-TYPO",
        vin: "3C6UR5HL2JG24044",
        year: 2018,
      }),
      // Missing VIN -> rejected.
      makeRawRow({ astStoreNumber: 5, stockId: "STK-NOVIN", vin: null }),
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, SINGLE_YARD_HTML),
          searchPageEntry(1, pageRows),
        ]),
        priorState: {
          priorCountsByYard: new Map([["PNS-GILBERT", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["PNS-GILBERT", priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const outcome = res.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.observedCount).toBe(10);
      expect(outcome.keptVehicles.map((k) => k.vin)).toEqual([rejectedValidVin]);
    }

    const publishedVins = new Set(res.vehicles.map((e) => e.vehicle.vin));
    expect(publishedVins.size).toBe(10);
    expect(publishedVins.has(departedVin)).toBe(false);
    expect(publishedVins.has(rejectedValidVin)).toBe(false);
    expect(res.rejectedDetails).toHaveLength(3);
  });
});
