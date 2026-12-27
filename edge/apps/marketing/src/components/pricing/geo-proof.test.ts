import { describe, expect, test } from "bun:test";
import { pricingProofHeadline, type GeoProofCatalog } from "./geo-proof.ts";

const catalog: GeoProofCatalog = {
  totalYards: 162,
  totalVehicles: 59000,
  totalWeekly: 4200,
  regions: [
    { code: "TX", name: "Texas", yards: 24, vehicles: 9100, weekly: 820 },
    { code: "WY", name: "Wyoming", yards: 1, vehicles: 180, weekly: 12 },
  ],
};

describe("pricingProofHeadline", () => {
  test("uses local regional counts when the state has at least 3 yards", () => {
    expect(pricingProofHeadline(catalog, "TX")).toEqual({
      headline: "Tracking 24 yards and 820 new donor arrivals this week in Texas.",
      geo: "TX",
    });
  });

  test("falls back to national totals for low-density or unknown regions", () => {
    expect(pricingProofHeadline(catalog, "WY")).toEqual({
      headline: "Tracking 162 yards and 4,200 new donor arrivals this week across North America.",
      geo: "national",
    });
    expect(pricingProofHeadline(catalog, null)).toEqual({
      headline: "Tracking 162 yards and 4,200 new donor arrivals this week across North America.",
      geo: "national",
    });
  });

  test("falls back cleanly when catalog is empty", () => {
    expect(pricingProofHeadline(null, "TX")).toEqual({
      headline:
        "Live donor inventory across self-service and regional salvage yards, rechecked daily.",
      geo: "national",
    });
  });
});
