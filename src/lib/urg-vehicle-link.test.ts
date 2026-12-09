import { describe, expect, test } from "bun:test";
import { UrgVehicleLink } from "./urg-vehicle-link";

describe("UrgVehicleLink.fromVehiclePage", () => {
  test.each([
    [
      "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981",
      "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/#J04254",
    ],
    [
      "https://centralautoliq.com/used-parts/FORD/F-150/C12345/2012",
      "https://centralautoliq.com/used-parts/FORD/F-150/#C12345",
    ],
    [
      "https://aviationauto.com/used-parts/ACURA/ILX/RR116/2020",
      "https://aviationauto.com/used-parts/ACURA/ILX/#RR116",
    ],
    [
      "https://hondapartsused.com/parts/HONDA/CIVIC/S45678/2006",
      "https://hondapartsused.com/parts/HONDA/CIVIC/#S45678",
    ],
    [
      "https://jimsimport.com/used-parts/ACURA/ILX/23F098/2018",
      "https://jimsimport.com/used-parts/ACURA/ILX/#23F098",
    ],
    [
      "https://www.jimsimport.com/used-parts/ACURA/ILX/23F098/2018",
      "https://www.jimsimport.com/used-parts/ACURA/ILX/#23F098",
    ],
  ])("%s links to its model page at the stock card", (stored, expected) => {
    expect(UrgVehicleLink.fromVehiclePage(stored)).toBe(expected);
  });

  test.each([
    [
      "https://caltonautoparts.com/parts/CHRYSLER/TOWN_and__COUNTRY/L03014/2016",
      "https://caltonautoparts.com/parts/CHRYSLER/TOWN_-and_COUNTRY/#L03014",
    ],
    [
      "https://caltonautoparts.com/parts/LINCOLN/LINCOLN_and__TOWN_CAR/K01234/2005",
      "https://caltonautoparts.com/parts/LINCOLN/LINCOLN_-and_TOWN_CAR/#K01234",
    ],
    [
      "https://centralautoliq.com/used-parts/CHRYSLER/TOWN_and__COUNTRY/ST1/2003",
      "https://centralautoliq.com/used-parts/CHRYSLER/TOWN_-and_COUNTRY/#ST1",
    ],
  ])(
    "%s uses the model page's ampersand spelling, not the vehicle link's",
    (stored, expected) => {
      expect(UrgVehicleLink.fromVehiclePage(stored)).toBe(expected);
    },
  );

  test("a trailing slash and a query do not change the result", () => {
    expect(
      UrgVehicleLink.fromVehiclePage(
        "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981/?ref=x",
      ),
    ).toBe("https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/#J04254");
  });

  test("encodes stock numbers with special characters in the fragment", () => {
    expect(
      UrgVehicleLink.fromVehiclePage(
        "https://jimsimport.com/used-parts/ACURA/ILX/23%20F%23098%3F/2018",
      ),
    ).toBe("https://jimsimport.com/used-parts/ACURA/ILX/#23%20F%23098%3F");
  });

  test("keeps a stock segment with malformed percent encoding as the server sent it", () => {
    expect(
      UrgVehicleLink.fromVehiclePage(
        "https://jimsimport.com/used-parts/ACURA/ILX/23%E0/2018",
      ),
    ).toBe("https://jimsimport.com/used-parts/ACURA/ILX/#23%25E0");
  });

  test.each([
    // iis-pro-v2 tenants still serve vehicle pages.
    "https://chuckransautoparts.com/parts/DODGE/CARAVAN/S999991/2008",
    "https://dentonauto.com/parts/FORD/F-150/D12345/2012",
    "https://caltonautoparts.evil.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981",
    // Affected hosts, other path shapes.
    "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/",
    "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254",
    "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981/extra",
    "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/81",
    "https://caltonautoparts.com/inventory/AMERICAN_MOTORS/CONCORD/J04254/1981",
    "https://aviationauto.com/inventory/",
    "ftp://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981",
    "not a url",
    "",
  ])("leaves %s unchanged", (stored) => {
    expect(UrgVehicleLink.fromVehiclePage(stored)).toBeNull();
  });
});
