import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { pullNSaveYards } from "../pullnsave/yard.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { PULLNSAVE_KNOWN_YARDS, PULLNSAVE_SOURCE } from "./pullnsave.ts";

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

function makePriorVehicle(vin: string, overrides: Partial<CensusVehicle> = {}): CensusVehicle {
  return {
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
  contentType = "application/json; charset=utf-8",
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
        headers: { "content-type": contentType },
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
  test("keeps reviewed yard definitions in sync with pullnsave/yard.ts", () => {
    expect(pullNSaveYards).toHaveLength(8);
    expect(pullNSaveYards).toEqual(PULLNSAVE_KNOWN_YARDS.map(({ yard }) => ({ yard })));
  });

  test("streams multi-yard pages, maps canonical fields, dedupes VINs, and warns on skipped store 8", async () => {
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
      // Unlisted store 8 should be excluded cleanly with a summary warning and no rejection.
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
          searchPageEntry(3, []),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(4);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    expect(res.finalOutcome.outcomes).toHaveLength(8);
    expect(
      res.finalOutcome.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o)),
    ).toBe(true);
    expect(res.vehicles).toHaveLength(102);
    expect(res.rejectedDetails).toHaveLength(0);
    expect(res.vehicles.some((e) => e.vehicle.vin === "1G6VS3388LU125931")).toBe(false);
    expect(res.warnings).toContain(
      "Pull-N-Save yard 8: skipped 1 vehicles because it is not listed in the current public inventory selector.",
    );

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

  test("repairs 17-char O/Q/I VINs strictly on ISO 3779 check-digit match and preserves stub VINs via vin-or-yard-id", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, SINGLE_YARD_HTML),
          searchPageEntry(1, [
            // O->0 passes ISO 3779 check digit -> repaired to real 17-char VIN.
            makeRawRow({
              astStoreNumber: 5,
              stockId: "STK098645-5",
              vin: "3FAHPOHA3AR104758",
              year: 2010,
              make: "FORD",
              model: "FUSION",
            }),
            // I->1 passes ISO 3779 check digit -> repaired to real 17-char VIN.
            makeRawRow({
              astStoreNumber: 5,
              stockId: "STK099818-5",
              vin: "1G3AG55NIP6303197",
              year: 1993,
              make: "OLDSMOBILE",
              model: "CUTLASS CIERA",
            }),
            // 17-char O/Q/I string that FAILS ISO 3779 check digit -> must NOT emit repaired VIN; falls back to ~nv1:.
            makeRawRow({
              astStoreNumber: 5,
              stockId: "STK099900-5",
              vin: "3FAHPOHA9AR104758",
              year: 2010,
              make: "FORD",
              model: "FUSION",
            }),
            // 16-char truncated VIN with real stockId -> preserved via ~nv1: synthetic key.
            makeRawRow({
              astStoreNumber: 5,
              stockId: "STK090658-5",
              vin: "3C6UR5HL2JG24044",
              year: 2018,
              make: "RAM",
              model: "2500",
            }),
            // Placeholder stub VIN with real stockId -> preserved via ~nv1: synthetic key.
            makeRawRow({
              astStoreNumber: 5,
              stockId: "STK079537-5",
              vin: "N0VN",
              year: 1960,
              make: "PLYMOUTH",
              model: "VALIANT",
            }),
            // Invalid VIN with blank stockId -> rejected cleanly.
            makeRawRow({
              astStoreNumber: 5,
              stockId: "   ",
              vin: "3FAHPOHA9AR104758",
              year: 2010,
              make: "FORD",
              model: "FUSION",
            }),
          ]),
          searchPageEntry(2, []),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(5);
    expect(res.rejectedDetails).toHaveLength(1);

    const byStock = new Map(res.vehicles.map((e) => [e.vehicle.stockNumber, e.vehicle.vin]));
    expect(byStock.get("STK098645-5")).toBe("3FAHP0HA3AR104758");
    expect(byStock.get("STK099818-5")).toBe("1G3AG55N1P6303197");
    expect(byStock.get("STK099900-5")).toBe("~nv1:pullnsave:PNS-GILBERT:STK099900-5:g1");
    expect(byStock.get("STK090658-5")).toBe("~nv1:pullnsave:PNS-GILBERT:STK090658-5:g1");
    expect(byStock.get("STK079537-5")).toBe("~nv1:pullnsave:PNS-GILBERT:STK079537-5:g1");
  });

  test("preserves JunkyardIndex/1.0 User-Agent on /inventory/ and admin-ajax.php", async () => {
    const htmlWithStore10 = SINGLE_YARD_HTML.replace(
      "</select>",
      '<option value="10">Pull N Save - Mesa</option></select>',
    );

    const seenUserAgents = new Map<string, string | null>();

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, htmlWithStore10),
          ajaxMetaEntry(
            10,
            {
              success: true,
              data: [
                {
                  astStoreNumber: 10,
                  yardName: "Pull N Save - Mesa",
                  yardAddress: "100 Main St, Mesa, AZ",
                  yardZip: "85201",
                },
              ],
            },
            200,
            "text/html; charset=UTF-8",
          ),
          zipGeoEntry("85201", { places: [{ latitude: "33.43", longitude: "-111.85" }] }),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 5, stockId: "STK1-5", vin: makeValidVin(1) }),
            makeRawRow({ astStoreNumber: 10, stockId: "STK2-10", vin: makeValidVin(2) }),
          ]),
          searchPageEntry(2, []),
        ]),
        wrapFetch: (baseFetch) => async (input, init) => {
          const url = input instanceof URL ? input.href : input;
          const headers = new Headers(init?.headers);
          seenUserAgents.set(url, headers.get("user-agent"));

          return baseFetch(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(seenUserAgents.get(INVENTORY_URL)).toBe("JunkyardIndex/1.0");
    expect(seenUserAgents.get(AJAX_URL)).toBe("JunkyardIndex/1.0");
    expect(seenUserAgents.get(SEARCH_URL)).toContain("Mozilla/5.0");
  });

  test("accepts confirmed terminal empty page after an exact 100-row page and skips all-unlisted intermediate pages", async () => {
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
          searchPageEntry(4, []),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(5);
    expect(res.vehicles).toHaveLength(100);
    expect(res.warnings).toContain(
      "Pull-N-Save yard 8: skipped 100 vehicles because it is not listed in the current public inventory selector.",
    );

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }
  });

  test("fails closed when a yard has 140 cars and page 3 falsely returns empty after a full page", async () => {
    const twoYardHtml = `
      <select id="pns_yard">
        <option value="0">All Yards</option>
        <option value="1">Pull N Save - Salt Lake City</option>
        <option value="5">Pull N Save - Gilbert</option>
      </select>
      <script>var pns_inventory_sf_ajax = {"nonce":"nonce-123"};</script>
    `;

    const page1 = [
      ...Array.from({ length: 50 }, (_, i) =>
        makeRawRow({ astStoreNumber: 5, stockId: `STKG1-${i}`, vin: makeValidVin(i + 1) }),
      ),
      ...Array.from({ length: 50 }, (_, i) =>
        makeRawRow({ astStoreNumber: 1, stockId: `STKS1-${i}`, vin: makeValidVin(200 + i) }),
      ),
    ];

    const page2 = [
      ...Array.from({ length: 50 }, (_, i) =>
        makeRawRow({ astStoreNumber: 5, stockId: `STKG2-${i}`, vin: makeValidVin(51 + i) }),
      ),
      ...Array.from({ length: 50 }, (_, i) =>
        makeRawRow({ astStoreNumber: 1, stockId: `STKS2-${i}`, vin: makeValidVin(250 + i) }),
      ),
    ];

    const page4 = Array.from({ length: 40 }, (_, i) =>
      makeRawRow({ astStoreNumber: 5, stockId: `STKG4-${i}`, vin: makeValidVin(101 + i) }),
    );

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, twoYardHtml),
          searchPageEntry(1, page1),
          searchPageEntry(2, page2),
          searchPageEntry(3, []),
          searchPageEntry(4, page4),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(5);
    expect(res.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(res.finalOutcome.reason).toContain(
        "after empty page 3 following a full 100-record page",
      );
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

  test("fails closed when confirmation page after a short (<100) page returns more records", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, SINGLE_YARD_HTML),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 5, stockId: "STK1-5", vin: makeValidVin(1) }),
            makeRawRow({ astStoreNumber: 5, stockId: "STK2-5", vin: makeValidVin(2) }),
          ]),
          searchPageEntry(2, [
            makeRawRow({ astStoreNumber: 5, stockId: "STK3-5", vin: makeValidVin(3) }),
          ]),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(res.finalOutcome.reason).toContain("after short page 1 (2/100 records)");
    }
  });

  test("discovers a newly listed yard via text/html admin-ajax + zippopotam while keeping yard entrance lat/lng null", async () => {
    const htmlWithStore10 = SINGLE_YARD_HTML.replace(
      "</select>",
      '<option value="10">Pull N Save - Mesa</option></select>',
    );

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, htmlWithStore10),
          ajaxMetaEntry(
            10,
            {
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
            },
            200,
            "text/html; charset=UTF-8",
          ),
          zipGeoEntry("85201", {
            places: [{ latitude: "33.43", longitude: "-111.85" }],
          }),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 5, stockId: "STK1-5", vin: makeValidVin(1) }),
            makeRawRow({ astStoreNumber: 10, stockId: "STK2-10", vin: makeValidVin(2) }),
          ]),
          searchPageEntry(2, []),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(5);
    expect(res.vehicles).toHaveLength(2);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const yard10Outcome = res.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "PNS-10",
      );

      expect(
        yard10Outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard10Outcome),
      ).toBe(true);

      if (yard10Outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard10Outcome)) {
        // ZIP centroid must NOT overwrite yard entrance coordinates.
        expect(yard10Outcome.yard.lat).toBeNull();
        expect(yard10Outcome.yard.lng).toBeNull();
        expect(yard10Outcome.yard.address).toBe("100 Main St");
        expect(yard10Outcome.yard.postalCode).toBe("85201");
      }
    }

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

  test("warns and isolates metadata outages (HTTP 403 or success=false) for a newly listed yard without blocking known yards", async () => {
    const htmlWithStore10 = SINGLE_YARD_HTML.replace(
      "</select>",
      '<option value="10">Pull N Save - Mesa</option></select>',
    );

    for (const [label, metaPage, expectedFragment] of [
      ["HTTP 403", ajaxMetaEntry(10, { success: false, data: [] }, 403), "metadata request failed"],
      [
        "success=false",
        ajaxMetaEntry(10, { success: false, data: [] }, 200),
        "admin-ajax returned success=false",
      ],
    ] as const) {
      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: PULLNSAVE_SOURCE,
          recording: makeRecording([
            htmlPage(INVENTORY_URL, htmlWithStore10),
            metaPage,
            searchPageEntry(1, [
              makeRawRow({ astStoreNumber: 5, stockId: "STK1-5", vin: makeValidVin(1) }),
              makeRawRow({ astStoreNumber: 10, stockId: "STK2-10", vin: makeValidVin(2) }),
            ]),
            searchPageEntry(2, []),
          ]),
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome), label).toBe(true);
      expect(res.vehicles, label).toHaveLength(1);
      expect(res.vehicles[0]?.vehicle.locationCode, label).toBe("PNS-GILBERT");
      expect(res.rejectedDetails, label).toHaveLength(0);
      expect(
        res.warnings.some((w) => w.includes(expectedFragment)),
        label,
      ).toBe(true);
      expect(
        res.warnings.some((w) => w.includes("yard 10: skipped 1 vehicles")),
        label,
      ).toBe(true);
    }
  });

  test("delisting a yard with prior inventory holds the vanished yard as KeptYard(no-pages-visited) while accepting remaining listed yards", async () => {
    const withoutSlc = YARD_LIST_HTML.replace(/<option value="1">[^<]*<\/option>/u, "");

    const slcPrior = makePriorVehicle(makeValidVin(1), {
      locationCode: "PNS-SLC",
      locationName: "Pull N Save - Salt Lake City",
      locationCity: "Salt Lake City",
      state: "Utah",
      stateAbbr: "UT",
    });

    const gilbertPrior = makePriorVehicle(makeValidVin(2));

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, withoutSlc),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 1, stockId: "STK1-1", vin: makeValidVin(1) }),
            makeRawRow({ astStoreNumber: 5, stockId: "STK2-5", vin: makeValidVin(2) }),
          ]),
          searchPageEntry(2, []),
        ]),
        priorState: {
          priorCountsByYard: new Map([
            ["PNS-SLC", 1],
            ["PNS-GILBERT", 1],
          ]),
          priorVehiclesByYard: new Map([
            ["PNS-SLC", [slcPrior]],
            ["PNS-GILBERT", [gilbertPrior]],
          ]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.locationCode).toBe("PNS-GILBERT");
    expect(res.warnings).toContain(
      "Pull-N-Save yard 1: skipped 1 vehicles because it is not listed in the current public inventory selector.",
    );

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const slcOutcome = res.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "PNS-SLC",
      );

      expect(slcOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(slcOutcome)).toBe(
        true,
      );

      if (slcOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(slcOutcome)) {
        expect(slcOutcome.reason).toBe("no-pages-visited");
        expect(slcOutcome.priorCount).toBe(1);
      }
    }
  });

  test("defers with RetryLater on 3 consecutive SiteGround challenges and recovers cleanly on resume", async () => {
    // 1. Transient challenge clears within the same chunk -> Complete with 0 RetryLater.
    const transient = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, CHALLENGE_HTML, 202, { "sg-captcha": "challenge" }),
          htmlPage(INVENTORY_URL, SINGLE_YARD_HTML, 200),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 5, stockId: "STK1-5", vin: makeValidVin(1) }),
          ]),
          searchPageEntry(2, []),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(transient.finalOutcome)).toBe(true);
    expect(transient.retryLaterCount).toBe(0);
    expect(transient.requestsServed).toBe(4);
    expect(transient.vehicles).toHaveLength(1);

    // 2. Three consecutive challenges without advancing -> RetryLater with 15-minute cooldown (NOT Failed), cursor preserved.
    const deferred = await Effect.runPromise(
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

    expect(ChunkRunOutcome.$is("RetryLater")(deferred.finalOutcome)).toBe(true);
    expect(deferred.requestsServed).toBe(3);
    expect(deferred.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("RetryLater")(deferred.finalOutcome)) {
      expect(deferred.finalOutcome.retryAfterMs).toBe(15 * 60_000);
      expect(deferred.finalOutcome.reason).toContain("SiteGround bot challenge");
    }

    // 3. Four consecutive challenges (3 in chunk 1 -> RetryLater; 1 in chunk 2 -> in-chunk retry -> real HTML) -> Complete!
    const recoveredAfterDefer = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, CHALLENGE_HTML, 202, { "sg-captcha": "challenge" }),
          htmlPage(INVENTORY_URL, CHALLENGE_HTML, 202, { "sg-captcha": "challenge" }),
          htmlPage(INVENTORY_URL, CHALLENGE_HTML, 200),
          htmlPage(INVENTORY_URL, CHALLENGE_HTML, 202, { "sg-captcha": "challenge" }),
          htmlPage(INVENTORY_URL, SINGLE_YARD_HTML, 200),
          searchPageEntry(1, [
            makeRawRow({ astStoreNumber: 5, stockId: "STK1-5", vin: makeValidVin(1) }),
          ]),
          searchPageEntry(2, []),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(recoveredAfterDefer.finalOutcome)).toBe(true);
    expect(recoveredAfterDefer.retryLaterCount).toBe(1);
    expect(recoveredAfterDefer.requestsServed).toBe(7);
    expect(recoveredAfterDefer.vehicles).toHaveLength(1);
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

  test("rejects HTTP 206 partial directory response at transport before any inventory request", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([htmlPage(INVENTORY_URL, YARD_LIST_HTML, 206)]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(1);
    expect(res.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("RetryLater")(res.finalOutcome)) {
      expect(res.finalOutcome.reason).toContain("HTTP 206");
    }
  });

  test("rejects malformed vehicles, drops departed priors, and keeps valid-VIN rejected priors", async () => {
    const liveVins = Array.from({ length: 10 }, (_, i) => makeValidVin(i + 1));
    const departedVin = makeValidVin(900);
    const rejectedValidVin = makeValidVin(901);

    const priorVehicles = [
      ...liveVins.map((vin) => makePriorVehicle(vin)),
      makePriorVehicle(departedVin),
      makePriorVehicle(rejectedValidVin),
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
      // Missing VIN AND blank stock -> rejected cleanly.
      makeRawRow({ astStoreNumber: 5, stockId: "   ", vin: null }),
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLNSAVE_SOURCE,
        recording: makeRecording([
          htmlPage(INVENTORY_URL, SINGLE_YARD_HTML),
          searchPageEntry(1, pageRows),
          searchPageEntry(2, []),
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
    expect(res.rejectedDetails).toHaveLength(2);
  });
});
