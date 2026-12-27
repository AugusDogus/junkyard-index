import { expect, test } from "bun:test";
import { hollanderDrift } from "./census-drift.ts";
import type { HollanderPage } from "./roster.ts";

test("hollanderDrift accepts swapped duplicate-vehicle rows differing in part-show ID and imageUrl while rejecting field changes and distinct-vehicle swaps", () => {
  const shared = {
    displayYear: "'18",
    make: "TOYOTA",
    model: "PRIUS",
    vin: "JTDKARFP4J3093605",
    stock: "B08105",
  };

  const rowA = {
    ...shared,
    imageUrl: null,
    url: "https://strickerauto.hollanderstores.com/VehicleDealerShowParts/2364/72421697",
  };

  const rowB = {
    ...shared,
    imageUrl: "https://d1vnbry5hm94g5.cloudfront.net/VK/N5/XU/T4/S-T.jpg",
    url: "https://strickerauto.hollanderstores.com/VehicleDealerShowParts/2364/72595109",
  };

  const other = {
    displayYear: "'19",
    make: "HONDA",
    model: "CIVIC",
    vin: "2HGFC2F69KH500001",
    stock: "B08106",
    imageUrl: null,
    url: "https://strickerauto.hollanderstores.com/VehicleDealerShowParts/2364/72595110",
  };

  const opening: HollanderPage = { yard: "strickerauto", total: 3, rows: [rowA, rowB, other] };

  expect(hollanderDrift(opening, { ...opening, rows: [rowB, rowA, other] })).toBeNull();
  expect(
    hollanderDrift(opening, {
      ...opening,
      rows: [{ ...rowB, imageUrl: "https://example.com/new.jpg" }, rowA, other],
    }),
  ).toContain("changed imageUrl");
  expect(hollanderDrift(opening, { ...opening, rows: [rowA, other, rowB] })).toContain(
    "order changed",
  );
});
