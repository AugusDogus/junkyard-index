import { describe, expect, test } from "bun:test";
import { VehicleDestination } from "./vehicle-destination.ts";

describe("URG sold-page vehicle links", () => {
  test.each([
    [
      "calton",
      "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/J04254/1981",
      "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/#J04254",
    ],
    [
      "jimsimport",
      "https://jimsimport.com/used-parts/ACURA/ILX/23F098/2018",
      "https://jimsimport.com/used-parts/ACURA/ILX/#23F098",
    ],
    [
      "central",
      "https://centralautoliq.com/used-parts/ACURA/ILX/ST1/2003",
      "https://centralautoliq.com/used-parts/ACURA/ILX/#ST1",
    ],
    [
      "aviation",
      "https://aviationauto.com/used-parts/ACURA/ILX/RR116/2020",
      "https://aviationauto.com/used-parts/ACURA/ILX/#RR116",
    ],
    [
      "scotts",
      "https://hondapartsused.com/used-parts/HONDA/CIVIC/S45678/2006",
      "https://hondapartsused.com/used-parts/HONDA/CIVIC/#S45678",
    ],
  ] as const)("%s opens the model inventory at the vehicle", (source, detailsUrl, href) => {
    expect(VehicleDestination.resolve({ source, detailsUrl })).toEqual({
      kind: "inventory",
      href,
      label: "View inventory",
    });
  });

  test("vehicle pages on unaffected URG hosts are kept", () => {
    const detailsUrl = "https://chuckransautoparts.com/parts/DODGE/CARAVAN/S999991/2008";

    expect(VehicleDestination.resolve({ source: "urgiis", detailsUrl })).toEqual({
      kind: "inventory",
      href: detailsUrl,
      label: "View inventory",
    });
  });
});
