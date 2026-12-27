import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { VINPLUS_API, VINPLUS_APP_ORIGIN, VINPLUS_SEARCH_URL } from "../platforms/vinplus.ts";
import { PICKERS_SOURCE } from "./pickers.ts";

const DAY: IngestionDay = "2026-12-27";

interface SyntheticPickersYard {
  readonly code: "pickers-texarkana" | "pickers-longview" | "pickers-reno";
  readonly origin: string;
  readonly appUrl: string;
  readonly locationId: string;
  readonly vendorName: string;
  readonly photoDirectory: string;
  readonly addressLine: string;
  readonly cityStateZip: string;
  readonly phone: string;
  readonly activeStatement: string;
  readonly isLongview?: boolean;
  readonly headers: readonly string[];
}

const YARDS: readonly SyntheticPickersYard[] = [
  {
    code: "pickers-texarkana",
    origin: "https://pickerstxk.com",
    appUrl: `${VINPLUS_APP_ORIGIN}/parts/pickers-texarkana`,
    locationId: "pickers_texarkana",
    vendorName: "Pickers Texarkana",
    photoDirectory: "PickersInventoryPhotos",
    addressLine: "5512 E 9th Street",
    cityStateZip: "Texarkana, AR 71854",
    phone: "870-772-1880",
    activeStatement: "maintaining an inventory of more than 500 vehicles, rotating constantly.",
    headers: ["YEAR", "MAKE", "MODEL", "COLOR", "REFERENCE", "ROW", "ARRIVAL DATE", "IMAGE"],
  },
  {
    code: "pickers-longview",
    origin: "https://pickerslongview.com",
    appUrl: `${VINPLUS_APP_ORIGIN}/parts/pickers-longview`,
    locationId: "pickers_longview",
    vendorName: "Pickers Longview",
    photoDirectory: "PickersLongviewPhotos",
    addressLine: "5910 W Marshall Ave",
    cityStateZip: "Longview, TX 75604",
    phone: "903-459-4470",
    activeStatement:
      "Joe Boys U-Pull-It auto parts facility in Longview, TX is now Pickers Self-Service Auto Parts.",
    isLongview: true,
    headers: ["YEAR", "MAKE", "MODEL", "REF", "COLOR", "ROW", "ARRIVAL DATE", "IMAGE"],
  },
  {
    code: "pickers-reno",
    origin: "https://pickersreno.com",
    appUrl: `${VINPLUS_APP_ORIGIN}/parts/pickers-reno`,
    locationId: "pickers_reno",
    vendorName: "Pickers Reno",
    photoDirectory: "PickersRenoInventoryPhotos",
    addressLine: "7090 Lamar Rd",
    cityStateZip: "Reno, TX 75462",
    phone: "888-402-3829",
    activeStatement:
      'The "You-Pull-It" auto parts facility at Pickers maintains an inventory of more than 500 vehicles, rotating constantly.',
    headers: ["YEAR", "MAKE", "MODEL", "COLOR", "REFERENCE", "ROW", "ARRIVAL DATE", "PHOTO"],
  },
];

function makeConfigJson(yard: SyntheticPickersYard): string {
  return JSON.stringify({
    success: true,
    yard_info: {
      yard_id: "tri_state_iron_metal",
      resolved_location_id: yard.locationId,
      status: "active",
      locations: [
        {
          location_id: yard.locationId,
          location_name: yard.vendorName,
        },
      ],
    },
  });
}

function makeInventoryHtml(
  yard: SyntheticPickersYard,
  makes: readonly string[],
  rows: readonly {
    readonly year: string;
    readonly make: string;
    readonly model: string;
    readonly color: string;
    readonly ref: string;
    readonly row: string;
    readonly date: string;
    readonly stock: string;
  }[],
): string {
  const makeOptions = makes.map((m) => `<option value="${m}">${m}</option>`).join("");

  const headerCells = yard.headers
    .map((h) => (yard.isLongview === true && h === "REF" ? "<th>REF</>" : `<th>${h}</th>`))
    .join("");

  const headerMarkup =
    yard.isLongview === true ? `<thead><tr>${headerCells}</tr></thead>` : `<tr>${headerCells}</tr>`;

  const rowMarkup = rows
    .map((r) => {
      const col3 = yard.isLongview === true ? r.ref : r.color;
      const col4 = yard.isLongview === true ? r.color : r.ref;
      const img = `/${yard.photoDirectory}/${r.stock}.jpg`;

      return `<tr><td>${r.year}</td><td>${r.make}</td><td>${r.model}</td><td>${col3}</td><td>${col4}</td><td>${r.row}</td><td>${r.date}</td><td><a href="${img}"><img src="${img}"></a></td></tr>`;
    })
    .join("");

  return [
    "<!doctype html><html><body>",
    `<p>${yard.addressLine}, ${yard.cityStateZip} | ${yard.phone}</p>`,
    `<a href="${yard.appUrl}">Search</a>`,
    `<a href="/Home/PartPrices">Prices</a>`,
    '<form id="searchinventory" action="/Home/Inventory" method="post">',
    `<select name="VehicleMake"><option value="">Select Make</option>${makeOptions}</select>`,
    '<select name="VehicleModel"><option value="">Select Model</option></select>',
    "</form>",
    `<table>${headerMarkup}${rowMarkup}</table>`,
    "</body></html>",
  ].join("");
}

function page(
  url: string,
  bodyText: string,
  opts?: {
    readonly method?: "GET" | "POST";
    readonly requestBody?: string | null;
    readonly contentType?: string;
  },
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "pickers",
      day: DAY,
      runId: "pickers-synthetic-3yards",
      request: {
        method: opts?.method ?? "GET",
        url,
        requestBody: opts?.requestBody ?? null,
      },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": opts?.contentType ?? "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

function searchPage(
  yard: SyntheticPickersYard,
  query: {
    readonly yearMin: number | null;
    readonly yearMax: number | null;
    readonly make: string | null;
    readonly model: string | null;
  },
  matches: readonly {
    readonly stock: string;
    readonly year: number;
    readonly vin: string;
    readonly make: string;
    readonly model: string;
    readonly daysInYard?: number;
  }[],
): RecordedPageEntry {
  const requestBody = JSON.stringify({
    yard_id: "tri_state_iron_metal",
    year_min: query.yearMin,
    year_max: query.yearMax,
    make: query.make,
    model: query.model,
    language: "en",
    location_id: yard.locationId,
  });

  const bodyText = JSON.stringify({
    success: true,
    match_count: matches.length,
    matches: matches.map((m) => ({
      stock: m.stock,
      year: m.year,
      yardLocation: yard.vendorName,
      sourceSystem: "crush",
      vin: m.vin,
      make: m.make,
      model: m.model,
      daysInYard: m.daysInYard ?? 10,
    })),
    search_criteria: {
      yard_id: "tri_state_iron_metal",
      year_min: query.yearMin,
      year_max: query.yearMax,
      make: query.make,
      model: query.model,
    },
  });

  return page(VINPLUS_SEARCH_URL, bodyText, {
    method: "POST",
    requestBody,
    contentType: "application/json",
  });
}

describe("Pickers source module (3 yards: Texarkana, Longview, Reno)", () => {
  test("replays all 3 yards cleanly including Longview swapped REF/COLOR columns, REF</> typo, and prior-roster confirmation", async () => {
    const pages: RecordedPageEntry[] = [];
    const [txk, lv, reno] = YARDS;

    if (txk === undefined || lv === undefined || reno === undefined) {
      throw new Error("Expected 3 synthetic Pickers yards.");
    }

    // Bootstrap pages for all 3 yards (config + native inventory entry).
    for (const y of YARDS) {
      pages.push(
        page(`${VINPLUS_API}/api/yard-info/${y.locationId}`, makeConfigJson(y), {
          contentType: "application/json",
        }),
        page(`${y.origin}/Home/Inventory`, makeInventoryHtml(y, ["FORD", "HONDA"], [])),
      );
    }

    // Native make POSTs for Texarkana (2 cars: 1 Ford, 1 Honda).
    pages.push(
      page(
        `${txk.origin}/Home/Inventory`,
        makeInventoryHtml(
          txk,
          ["FORD", "HONDA"],
          [
            {
              year: "2014",
              make: "FORD",
              model: "F150",
              color: "WHT",
              ref: "3.5L V6",
              row: "12",
              date: "12/20/2026",
              stock: "STK010001",
            },
          ],
        ),
        {
          method: "POST",
          requestBody: "VehicleMake=FORD&VehicleModel=",
        },
      ),
      page(
        `${txk.origin}/Home/Inventory`,
        makeInventoryHtml(
          txk,
          ["FORD", "HONDA"],
          [
            {
              year: "2016",
              make: "HONDA",
              model: "CIVIC",
              color: "SIL",
              ref: "2.0L",
              row: "8",
              date: "12/22/2026",
              stock: "STK010002",
            },
          ],
        ),
        {
          method: "POST",
          requestBody: "VehicleMake=HONDA&VehicleModel=",
        },
      ),
    );

    // Native make POSTs for Longview (2 Ford + 1 Honda; STK020002 is roster-only confirmed from priorRun!).
    pages.push(
      page(
        `${lv.origin}/Home/Inventory`,
        makeInventoryHtml(
          lv,
          ["FORD", "HONDA"],
          [
            {
              year: "2015",
              make: "FORD",
              model: "ESCAPE",
              color: "BLK",
              ref: "2.5L",
              row: "3",
              date: "12/19/2026",
              stock: "STK020001",
            },
            {
              year: "2013",
              make: "FORD",
              model: "FUSION",
              color: "GRY",
              ref: "2.0L",
              row: "4",
              date: "12/18/2026",
              stock: "STK020002",
            },
          ],
        ),
        {
          method: "POST",
          requestBody: "VehicleMake=FORD&VehicleModel=",
        },
      ),
      page(
        `${lv.origin}/Home/Inventory`,
        makeInventoryHtml(
          lv,
          ["FORD", "HONDA"],
          [
            {
              year: "2017",
              make: "HONDA",
              model: "ACCORD",
              color: "BLU",
              ref: "2.4L",
              row: "9",
              date: "12/21/2026",
              stock: "STK020003",
            },
          ],
        ),
        {
          method: "POST",
          requestBody: "VehicleMake=HONDA&VehicleModel=",
        },
      ),
    );

    // Native make POSTs for Reno (1 Ford, 1 Honda).
    pages.push(
      page(
        `${reno.origin}/Home/Inventory`,
        makeInventoryHtml(
          reno,
          ["FORD", "HONDA"],
          [
            {
              year: "2012",
              make: "FORD",
              model: "FOCUS",
              color: "RED",
              ref: "2.0L",
              row: "2",
              date: "12/17/2026",
              stock: "STK030001",
            },
          ],
        ),
        {
          method: "POST",
          requestBody: "VehicleMake=FORD&VehicleModel=",
        },
      ),
      page(
        `${reno.origin}/Home/Inventory`,
        makeInventoryHtml(
          reno,
          ["FORD", "HONDA"],
          [
            {
              year: "2018",
              make: "HONDA",
              model: "CR-V",
              color: "GRN",
              ref: "1.5L",
              row: "5",
              date: "12/23/2026",
              stock: "STK030002",
            },
          ],
        ),
        {
          method: "POST",
          requestBody: "VehicleMake=HONDA&VehicleModel=",
        },
      ),
    );

    // Contiguous [1886..2100] year-range search responses for all 3 yards (1 search call per yard).
    const wide = { yearMin: 1886, yearMax: 2100, make: null, model: null } as const;

    const txkWide = searchPage(txk, wide, [
      { stock: "STK010001", year: 2014, vin: "1FTFW1ET5EFA00001", make: "FORD", model: "F150" },
      { stock: "STK010002", year: 2016, vin: "19XFC2F59GE000002", make: "HONDA", model: "CIVIC" },
    ]);

    // STK020002 absent from API (tests priorRun confirmation on real Longview pattern).
    const lvWide = searchPage(lv, wide, [
      { stock: "STK020001", year: 2015, vin: "1FMCU0G72FUA00001", make: "FORD", model: "ESCAPE" },
      { stock: "STK020003", year: 2017, vin: "1HGCR2F36HA000003", make: "HONDA", model: "ACCORD" },
    ]);

    const renoWide = searchPage(reno, wide, [
      { stock: "STK030001", year: 2012, vin: "1FAHP3F22CL000001", make: "FORD", model: "FOCUS" },
      { stock: "STK030002", year: 2018, vin: "2HKRW2H58JH000002", make: "HONDA", model: "CR-V" },
    ]);

    pages.push(txkWide, lvWide, renoWide);

    const priorLongviewFusion: CensusVehicle = {
      source: "pickers",
      vin: "3FA6P0H71DR000002",
      year: 2013,
      make: "Ford",
      model: "FUSION",
      color: "Gray",
      stockNumber: "STK020002",
      imageUrl: "https://pickerslongview.com/PickersLongviewPhotos/STK020002.jpg",
      availableDate: "2026-12-18",
      locationCode: "pickers-longview",
      locationName: "Pickers Self-Service Auto Parts Longview",
      locationCity: "Longview",
      state: "Texas",
      stateAbbr: "TX",
      lat: 32.512129240164,
      lng: -94.829516480918,
      section: null,
      row: "4",
      space: null,
      detailsUrl: "https://pickerslongview.com/Home/Inventory",
      partsUrl: null,
      pricesUrl: "https://pickerslongview.com/Home/PartPrices",
      engine: "2.0L",
      trim: null,
      transmission: null,
    };

    const recording: RecordedRun = {
      source: "pickers",
      day: DAY,
      runId: "pickers-synthetic-3yards",
      pages,
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: PICKERS_SOURCE,
        recording,
        priorState: {
          priorCountsByYard: new Map([["pickers-longview", 1]]),
          priorVehiclesByYard: new Map([["pickers-longview", [priorLongviewFusion]]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    expect(result.finalOutcome.outcomes).toHaveLength(3);

    for (const outcome of result.finalOutcome.outcomes) {
      expect(VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }

    const byVin = new Map(result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    expect(byVin.size).toBe(7);

    // Verify Longview swapped REF/COLOR column mapping + canonical color/make normalization.
    const lvCar = byVin.get("1FMCU0G72FUA00001");
    expect(lvCar).toBeDefined();
    expect(lvCar?.color).toBe("Black");
    expect(lvCar?.engine).toBe("2.5L");
    expect(lvCar?.make).toBe("Ford");
    expect(lvCar?.availableDate).toBe("2026-12-19");
    expect(lvCar?.imageUrl).toBe("https://pickerslongview.com/PickersLongviewPhotos/STK020001.jpg");
    expect(lvCar?.pricesUrl).toBe("https://pickerslongview.com/Home/PartPrices");

    // Verify Longview roster-only STK020002 was confirmed from priorRun with its prior VIN.
    expect(byVin.has("3FA6P0H71DR000002")).toBe(true);

    // Verify Texarkana Arkansas state mapping + image path.
    const txkCar = byVin.get("1FTFW1ET5EFA00001");
    expect(txkCar?.state).toBe("Arkansas");
    expect(txkCar?.stateAbbr).toBe("AR");
    expect(txkCar?.color).toBe("White");
    expect(txkCar?.engine).toBe("3.5L V6");

    // Verify Reno PHOTO column + image path.
    const renoCar = byVin.get("1FAHP3F22CL000001");
    expect(renoCar?.imageUrl).toBe(
      "https://pickersreno.com/PickersRenoInventoryPhotos/STK030001.jpg",
    );
    expect(renoCar?.row).toBe("2");
  });

  test("rejects a row missing a stock photo without failing the make page, and holds a yard on a cut-off <select>", async () => {
    const [txk, lv, reno] = YARDS;

    if (txk === undefined || lv === undefined || reno === undefined) {
      throw new Error("Expected 3 synthetic Pickers yards.");
    }

    const txkFordWithMissingPhoto = [
      "<!doctype html><html><body>",
      `<p>${txk.addressLine}, ${txk.cityStateZip} | ${txk.phone}</p>`,
      "<table><tr><th>YEAR</th><th>MAKE</th><th>MODEL</th><th>COLOR</th><th>REFERENCE</th><th>ROW</th><th>ARRIVAL DATE</th><th>IMAGE</th></tr>",
      `<tr><td>2014</td><td>FORD</td><td>F150</td><td>WHT</td><td>3.5L</td><td>12</td><td>12/20/2026</td><td><a href="/${txk.photoDirectory}/STK010001.jpg">img</a></td></tr>`,
      `<tr><td>2015</td><td>FORD</td><td>F150</td><td>RED</td><td>5.0L</td><td>13</td><td>12/21/2026</td><td><a href="/${txk.photoDirectory}/STK010002.jpg">img</a></td></tr>`,
      `<tr><td>2016</td><td>FORD</td><td>F150</td><td>BLU</td><td>2.7L</td><td>14</td><td>12/22/2026</td><td><a href="/${txk.photoDirectory}/STK010003.jpg">img</a></td></tr>`,
      `<tr><td>2017</td><td>FORD</td><td>F150</td><td>BLK</td><td>3.5L</td><td>15</td><td>12/23/2026</td><td><a href="/${txk.photoDirectory}/STK010004.jpg">img</a></td></tr>`,
      "<tr><td>2018</td><td>FORD</td><td>MUSTANG</td><td>SIL</td><td>5.0L</td><td>16</td><td>12/24/2026</td><td>No Photo</td></tr>",
      "</table></body></html>",
    ].join("");

    // Cut off before </select> on Longview: must hold Longview without breaking Texarkana or Reno.
    const cutOffSelectHtml = [
      `<!doctype html><html><body><p>${lv.phone}</p>`,
      '<form><select name="VehicleMake"><option value="">Select Make</option><option value="FORD">FORD</option>',
    ].join("");

    const wide = { yearMin: 1886, yearMax: 2100, make: null, model: null } as const;

    const txkSearch = searchPage(txk, wide, [
      { stock: "STK010001", year: 2014, vin: "1FTFW1ET5EFA00001", make: "FORD", model: "F150" },
      { stock: "STK010002", year: 2015, vin: "1FTFW1ET5FFA00002", make: "FORD", model: "F150" },
      { stock: "STK010003", year: 2016, vin: "1FTFW1ET5GFA00003", make: "FORD", model: "F150" },
      { stock: "STK010004", year: 2017, vin: "1FTFW1ET5HFA00004", make: "FORD", model: "F150" },
    ]);

    const renoSearch = searchPage(reno, wide, [
      { stock: "STK030001", year: 2012, vin: "1FAHP3F22CL000001", make: "FORD", model: "FOCUS" },
    ]);

    const recording: RecordedRun = {
      source: "pickers",
      day: DAY,
      runId: "pickers-row-failure-and-cutoff-select",
      pages: [
        page(`${VINPLUS_API}/api/yard-info/${txk.locationId}`, makeConfigJson(txk), {
          contentType: "application/json",
        }),
        page(`${txk.origin}/Home/Inventory`, makeInventoryHtml(txk, ["FORD"], [])),
        page(`${VINPLUS_API}/api/yard-info/${lv.locationId}`, makeConfigJson(lv), {
          contentType: "application/json",
        }),
        page(`${lv.origin}/Home/Inventory`, cutOffSelectHtml),
        page(`${VINPLUS_API}/api/yard-info/${reno.locationId}`, makeConfigJson(reno), {
          contentType: "application/json",
        }),
        page(`${reno.origin}/Home/Inventory`, makeInventoryHtml(reno, ["FORD"], [])),
        page(`${txk.origin}/Home/Inventory`, txkFordWithMissingPhoto, {
          method: "POST",
          requestBody: "VehicleMake=FORD&VehicleModel=",
        }),
        page(
          `${reno.origin}/Home/Inventory`,
          makeInventoryHtml(
            reno,
            ["FORD"],
            [
              {
                year: "2012",
                make: "FORD",
                model: "FOCUS",
                color: "RED",
                ref: "2.0L",
                row: "2",
                date: "12/17/2026",
                stock: "STK030001",
              },
            ],
          ),
          { method: "POST", requestBody: "VehicleMake=FORD&VehicleModel=" },
        ),
        txkSearch,
        renoSearch,
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: PICKERS_SOURCE,
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const byCode = new Map(
      result.finalOutcome.outcomes.map((o) => [
        VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code,
        o,
      ]),
    );

    const txkOutcome = byCode.get("pickers-texarkana");
    const lvOutcome = byCode.get("pickers-longview");
    const renoOutcome = byCode.get("pickers-reno");

    expect(txkOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(txkOutcome)).toBe(
      true,
    );
    expect(lvOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(lvOutcome)).toBe(true);

    if (lvOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(lvOutcome)) {
      expect(lvOutcome.reason).toBe("unreadable-opening");
    }

    expect(renoOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(renoOutcome)).toBe(
      true,
    );

    expect(
      result.vehicles.filter((e) => e.vehicle.locationCode === "pickers-texarkana"),
    ).toHaveLength(4);
    expect(result.rejectedDetails).toHaveLength(1);
    expect(result.rejectedDetails[0]?.yardCode).toBe("pickers-texarkana");
    expect(result.rejectedDetails[0]?.context).toEqual({
      stockNumber: null,
      partialVin: null,
      year: 2018,
      make: "Ford",
      model: "MUSTANG",
    });
  });
});
