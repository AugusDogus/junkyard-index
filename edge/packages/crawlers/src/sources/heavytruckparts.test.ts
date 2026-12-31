import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { htpListingUrl, htpSliceUrl, htpStoreUrl } from "../platforms/heavytruckparts.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { HEAVYTRUCKPARTS_SOURCE } from "./heavytruckparts.ts";

const DAY: IngestionDay = "2026-12-29";

function validVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1FUJGLDR";
  const suffix8 = `HL${String(100000 + seq).slice(-6)}`;
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);

  return `${prefix8}${check}${suffix8}`;
}

function rec(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-source-test",
      request: { method: "GET", url },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

describe("HeavyTruckParts source module", () => {
  test("declares all 5 full-service yards with shared origin group and 1.5s spacing", () => {
    expect(HEAVYTRUCKPARTS_SOURCE.source).toBe("heavytruckparts");
    expect(HEAVYTRUCKPARTS_SOURCE.site.sharedOriginGroup).toBe("heavytruckparts");
    expect(HEAVYTRUCKPARTS_SOURCE.site.limits?.spacingMs?.value).toBe(1_500);
    expect(HEAVYTRUCKPARTS_SOURCE.yards.kind).toBe("static");

    if (HEAVYTRUCKPARTS_SOURCE.yards.kind !== "static") return;

    expect(HEAVYTRUCKPARTS_SOURCE.yards.yards.map((y) => y.code)).toEqual([
      "rydemore",
      "westside",
      "allcounty",
      "crest",
      "american",
    ]);

    for (const yard of HEAVYTRUCKPARTS_SOURCE.yards.yards) {
      expect(yard.service.kind).toBe("full_service");
    }
  });

  test("applies make aliases, retail/equipment/american exclusions, and check-digit validation", async () => {
    const rydemore = { supplier: "4594927", store: "1" } as const;
    const american = { supplier: "3857491", store: "1" } as const;
    const vin1 = validVin(1);
    const vin2 = validVin(2);
    const vin3 = validVin(3);

    const rydemoreCards = [
      // Valid Western Star alias
      [
        '<div class="product">',
        '<a href="/item/Western-Star-Tr/4900/Complete-Vehicle/4594927/1/101"><img src="https://webp.heavytruckparts.net/image/Western-Star-Tr_4900_Complete-Vehicle_4594927_1_101_1.webp" /></a>',
        '<h3><a href="/item/Western-Star-Tr/4900/Complete-Vehicle/4594927/1/101">2016 WESTERN STAR TR 4900 Complete Vehicle</a></h3>',
        `<button onclick="create_estimate(4594927, 101, 1, 9000, 'WESTERN STAR TR', '4900', 'empty')">E</button>`,
        `<span class="prod-attrib">VIN #: ${vin1}</span>`,
        '<span class="prod-attrib">Engine: DD15</span>',
        '<span class="prod-attrib">Transmission: 18 Speed</span>',
        '<p class="product-price">Please Call</p>',
        '<p class="location">Sold by: Rydemore Heavy Duty Truck Parts Inc Location: FITCHBURG MA</p>',
        "<p>SALVAGE PARTS UNIT</p>",
        "</div>",
      ].join(""),
      // Valid UD TRUCK alias
      [
        '<div class="product">',
        '<a href="/item/UD-Truck/2600/Complete-Vehicle/4594927/1/102"></a>',
        '<h3><a href="/item/UD-Truck/2600/Complete-Vehicle/4594927/1/102">2012 UD TRUCK 2600 Complete Vehicle</a></h3>',
        `<button onclick="create_estimate(4594927, 102, 1, 9000, 'UD TRUCK', '2600', 'empty')">E</button>`,
        `<span class="prod-attrib">VIN #: ${vin2}</span>`,
        '<p class="product-price">Please Call</p>',
        '<p class="location">Sold by: Rydemore Heavy Duty Truck Parts Inc Location: FITCHBURG MA</p>',
        "<p>PARTING OUT</p>",
        "</div>",
      ].join(""),
      // Excluded retail resale ($ price without salvage keywords)
      [
        '<div class="product">',
        '<a href="/item/Freightliner/Cascadia/Complete-Vehicle/4594927/1/103"></a>',
        '<h3><a href="/item/Freightliner/Cascadia/Complete-Vehicle/4594927/1/103">2020 Freightliner Cascadia Complete Vehicle</a></h3>',
        `<button onclick="create_estimate(4594927, 103, 1, 9000, 'Freightliner', 'Cascadia', 'empty')">E</button>`,
        `<span class="prod-attrib">VIN #: ${validVin(10)}</span>`,
        '<p class="product-price">$45,000.00</p>',
        '<p class="location">Sold by: Rydemore Heavy Duty Truck Parts Inc Location: FITCHBURG MA</p>',
        "<p>Fleet maintained runs great</p>",
        "</div>",
      ].join(""),
      // Excluded equipment make (Deere)
      [
        '<div class="product">',
        '<a href="/item/Deere/310/Complete-Vehicle/4594927/1/104"></a>',
        '<h3><a href="/item/Deere/310/Complete-Vehicle/4594927/1/104">2018 Deere 310 Complete Vehicle</a></h3>',
        `<button onclick="create_estimate(4594927, 104, 1, 9000, 'Deere', '310', 'empty')">E</button>`,
        `<span class="prod-attrib">VIN #: ${validVin(11)}</span>`,
        '<p class="product-price">Please Call</p>',
        '<p class="location">Sold by: Rydemore Heavy Duty Truck Parts Inc Location: FITCHBURG MA</p>',
        "<p>SALVAGE</p>",
        "</div>",
      ].join(""),
    ];

    const americanCards = [
      // Accepted American salvage unit
      [
        '<div class="product">',
        '<a href="/item/Volvo/VNL/Vehicle-For-Sale/3857491/1/201"></a>',
        '<h3><a href="/item/Volvo/VNL/Vehicle-For-Sale/3857491/1/201">2017 Volvo VNL Vehicle For Sale</a></h3>',
        `<button onclick="create_estimate(3857491, 201, 1, 9000, 'Volvo', 'VNL', 'empty')">E</button>`,
        `<span class="prod-attrib">VIN #: ${vin3}</span>`,
        '<p class="product-price">Please Call</p>',
        '<p class="location">Sold by: American Truck Salvage Location: Phoenix AZ</p>',
        "<p>WRECKED SALVAGE UNIT</p>",
        "</div>",
      ].join(""),
      // Excluded American unproven salvage unit
      [
        '<div class="product">',
        '<a href="/item/Volvo/VNL/Vehicle-For-Sale/3857491/1/202"></a>',
        '<h3><a href="/item/Volvo/VNL/Vehicle-For-Sale/3857491/1/202">2018 Volvo VNL Vehicle For Sale</a></h3>',
        `<button onclick="create_estimate(3857491, 202, 1, 9000, 'Volvo', 'VNL', 'empty')">E</button>`,
        `<span class="prod-attrib">VIN #: ${validVin(12)}</span>`,
        '<p class="product-price">Please Call</p>',
        '<p class="location">Sold by: American Truck Salvage Location: Phoenix AZ</p>',
        "<p>USED TRUCK</p>",
        "</div>",
      ].join(""),
    ];

    const rydemoreHtml = `<!doctype html><html><body><div class="search_result_div">${rydemoreCards.join("")}</div></body></html>`;
    const americanHtml = `<!doctype html><html><body><div class="search_result_div">${americanCards.join("")}</div></body></html>`;
    const badStore = "<!doctype html><html><body><p>Closed</p></body></html>";

    const recording: RecordedRun = {
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-source-test",
      pages: [
        rec(
          htpStoreUrl(rydemore),
          `<!doctype html><html><body>Rydemore Heavy Duty Truck Parts Inc | 88 BENSON STREET | FITCHBURG, MA 01420 <a href="${htpListingUrl(rydemore, 1)}">Complete Vehicle - 4</a></body></html>`,
        ),
        rec(htpListingUrl(rydemore, 1), rydemoreHtml),
        rec(htpSliceUrl(rydemore, { start: 1000, end: 9999, make: null }, 1), rydemoreHtml),
        rec(htpStoreUrl({ supplier: "7641244", store: "1" }), badStore),
        rec(htpStoreUrl({ supplier: "7712369", store: "1" }), badStore),
        rec(htpStoreUrl({ supplier: "2251343", store: "1" }), badStore),
        rec(
          htpStoreUrl(american),
          `<!doctype html><html><body>American Truck Salvage | 2850 West Broadway Road | Phoenix, AZ 85041 <a href="${htpListingUrl(american, 1)}">Complete Vehicle - 2</a></body></html>`,
        ),
        rec(htpListingUrl(american, 1), americanHtml),
        rec(htpSliceUrl(american, { start: 1000, end: 9999, make: null }, 1), americanHtml),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: HEAVYTRUCKPARTS_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const rydemoreOut = res.finalOutcome.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "rydemore",
    );

    const americanOut = res.finalOutcome.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "american",
    );

    expect(rydemoreOut).toBeDefined();
    expect(americanOut).toBeDefined();

    const rydemoreVehicles = res.vehicles.filter((v) => v.vehicle.locationCode === "rydemore");
    expect(rydemoreVehicles).toHaveLength(2);
    expect(rydemoreVehicles.map((v) => v.vehicle.make).sort()).toEqual(["UD", "Western Star"]);
    expect(rydemoreVehicles.find((v) => v.vehicle.make === "Western Star")?.vehicle.engine).toBe(
      "DD15",
    );

    const americanVehicles = res.vehicles.filter((v) => v.vehicle.locationCode === "american");
    expect(americanVehicles).toHaveLength(1);
    expect(americanVehicles[0]?.vehicle.vin).toBe(vin3);
  });
});
