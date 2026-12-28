import { describe, expect, test } from "bun:test";
import { VehicleDestination } from "./vehicle-destination.ts";

describe("URG model-page fallback links", () => {
  test.each([
    [
      "calton",
      "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981",
      "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/#J04254",
      "J04254",
    ],
    [
      "jimsimport",
      "https://jimsimport.com/used-parts/ACURA/ILX/23F098/2018",
      "https://jimsimport.com/used-parts/ACURA/ILX/#23F098",
      "23F098",
    ],
    [
      "jimsimport",
      "https://www.jimsimport.com/used-parts/ACURA/ILX/23F098/2018",
      "https://www.jimsimport.com/used-parts/ACURA/ILX/#23F098",
      "23F098",
    ],
    [
      "central",
      "https://centralautoliq.com/used-parts/ACURA/ILX/ST1/2003",
      "https://centralautoliq.com/used-parts/ACURA/ILX/#ST1",
      "ST1",
    ],
    [
      "aviation",
      "https://aviationauto.com/used-parts/ACURA/ILX/RR116/2020",
      "https://aviationauto.com/used-parts/ACURA/ILX/#RR116",
      "RR116",
    ],
    [
      "scotts",
      "https://hondapartsused.com/used-parts/HONDA/CIVIC/S45678/2006",
      "https://hondapartsused.com/used-parts/HONDA/CIVIC/#S45678",
      "S45678",
    ],
    [
      "urgiis",
      "https://tilghmansautoparts.com/used-parts/ACURA/ILX/UI0212/2017",
      "https://tilghmansautoparts.com/used-parts/ACURA/ILX/#UI0212",
      "UI0212",
    ],
    [
      "denton",
      "https://dentonauto.com/used-parts/FORD/FORD_F150_PICKUP/AD6756/2018",
      "https://dentonauto.com/used-parts/FORD/FORD_F150_PICKUP/#AD6756",
      "AD6756",
    ],
  ] as const)(
    "broken %s car page routes to its model list with stock guidance",
    (source, detailsUrl, href, stock) => {
      expect(VehicleDestination.resolve({ source, detailsUrl, stockNumber: stock })).toEqual({
        kind: "inventory",
        href,
        label: "View model list",
        explanation: `Opens this yard's model list. Look for stock #${stock} on the page.`,
      });
    },
  );

  test.each([
    ["urgiis", "https://eagleautopart.com/parts/FORD/FORD_F150_PICKUP/GI7681/2018"],
    ["urgiis", "https://www.fitzautoparts.com/parts/ACURA/ILX/B01011/2019"],
    ["aplus", "https://aplusauto.parts/parts/LAND_ROVER/RANGE_ROVER/2921/2021"],
    ["pratt", "https://prattsautosalvage.com/parts/DODGE/JOURNEY/L60840/2019"],
    ["allied", "https://alliedautowrecking.com/parts/FORD/FORD_F350SD_PICKUP/26G091/2002"],
    ["oem", "https://oemautorecyclers.com/parts/CHEVROLET/EQUINOX/11630/2021"],
    ["chaz", "https://www.chazsauto.com/parts/BUICK/LESABRE/HZL152/2002"],
    ["northwest", "https://northwestautoparts.com/parts/KIA/SELTOS/D877/2024"],
    ["urgiis", "https://unitedautorecyclers.com/parts/ACURA/ILX/1018106/2013"],
    ["urgiis", "https://www.lambertsalvage.com/parts/ACURA/ILX/211677/2015"],
    ["urgiis", "https://norbsauto.com/parts/ACURA/CL/K15945/2001"],
    ["urgiis", "https://chuckransautoparts.com/parts/DODGE/CARAVAN/S999991/2008"],
  ] as const)("unaffected host keeps its direct car page (%s %s)", (source, detailsUrl) => {
    expect(VehicleDestination.resolve({ source, detailsUrl })).toEqual({
      kind: "inventory",
      href: detailsUrl,
      label: "View inventory",
    });
    expect(VehicleDestination.urgModelPageUrl(detailsUrl)).toBeNull();
  });

  test.each([
    [
      "https://caltonautoparts.com/parts/CHRYSLER/TOWN_and__COUNTRY/L03014/2016",
      "https://caltonautoparts.com/parts/CHRYSLER/TOWN_-and_COUNTRY/",
    ],
    [
      "https://centralautoliq.com/used-parts/CHRYSLER/TOWN_and__COUNTRY/ST1/2003",
      "https://centralautoliq.com/used-parts/CHRYSLER/TOWN_-and_COUNTRY/",
    ],
    [
      "https://tilghmansautoparts.com/used-parts/HONDA/CR~V/UE0114/2014",
      "https://tilghmansautoparts.com/used-parts/HONDA/CR~V/",
    ],
    [
      "https://dentonauto.com/used-parts/CHEVROLET/BLAZER_S10.JIMMY_S15/A5473/2002",
      "https://dentonauto.com/used-parts/CHEVROLET/BLAZER_S10.JIMMY_S15/",
    ],
  ] as const)("rewrites model-page slugs cleanly (%s)", (detailsUrl, expectedModelPage) => {
    expect(VehicleDestination.urgModelPageUrl(detailsUrl)).toBe(expectedModelPage);
  });

  test("urgModelPageUrl supports unanchored shipping-yard links and anchored single-car links", () => {
    const stored = "https://tilghmansautoparts.com/used-parts/ACURA/ILX/UI0212/2017/?ref=x";

    expect(VehicleDestination.urgModelPageUrl(stored)).toBe(
      "https://tilghmansautoparts.com/used-parts/ACURA/ILX/",
    );
    expect(VehicleDestination.urgModelPageUrl(stored, { includeStockAnchor: true })).toBe(
      "https://tilghmansautoparts.com/used-parts/ACURA/ILX/#UI0212",
    );
  });

  test("encodes stock numbers with special characters and preserves malformed percent encoding", () => {
    expect(
      VehicleDestination.urgModelPageUrl(
        "https://jimsimport.com/used-parts/ACURA/ILX/23%20F%23098%3F/2018",
        { includeStockAnchor: true },
      ),
    ).toBe("https://jimsimport.com/used-parts/ACURA/ILX/#23%20F%23098%3F");

    expect(
      VehicleDestination.urgModelPageUrl("https://jimsimport.com/used-parts/ACURA/ILX/23%E0/2018", {
        includeStockAnchor: true,
      }),
    ).toBe("https://jimsimport.com/used-parts/ACURA/ILX/#23%25E0");
  });

  test.each([
    "https://caltonautoparts.evil.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981",
    "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/",
    "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254",
    "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981/extra",
    "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/81",
    "https://caltonautoparts.com/inventory/AMERICAN_MOTORS/CONCORD/J04254/1981",
    "ftp://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981",
    "not a url",
    "",
  ])("leaves spoofed hosts and other path shapes unchanged (%s)", (stored) => {
    expect(VehicleDestination.urgModelPageUrl(stored)).toBeNull();
  });

  test("resolves acepickapart to its manual inventory search without referencing VIN", () => {
    const dest = VehicleDestination.resolve({
      source: "acepickapart",
      detailsUrl: null,
      stockNumber: "F31456",
    });

    expect(dest.kind).toBe("manual-search");

    if (dest.kind === "manual-search") {
      expect(dest.href).toBe("https://acepickapart.com/search-inventory/");
      expect(dest.explanation.toLowerCase()).not.toContain("vin");
      expect(dest.explanation).toContain("stock number");
    }
  });
});
