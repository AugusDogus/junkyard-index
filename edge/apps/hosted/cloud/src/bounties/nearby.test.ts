import { describe, expect, test } from "bun:test";
import { summarizeNearbyBounties, type NearbyBountyMatch } from "./nearby.ts";

const sample: readonly NearbyBountyMatch[] = [
  {
    id: "a527b213-5fd6-4e98-85c5-ccc5e72081ca",
    partName: "Oil pump plate and gears",
    yearMin: 2006,
    yearMax: 2006,
    make: "Subaru",
    model: "B9 Tribeca",
    bountyCents: 10000,
    platformFeeCents: 1500,
    pullerPayoutCents: 8500,
    shippingCents: 3500,
    distanceMiles: 12,
  },
  {
    id: "64a3c260-812a-4307-894c-eb4a8cf0c429",
    partName: "Wheel / Rim",
    yearMin: 2000,
    yearMax: 2005,
    make: "Ford",
    model: "Mustang",
    bountyCents: 15000,
    platformFeeCents: 2250,
    pullerPayoutCents: 12750,
    shippingCents: 3500,
    distanceMiles: 24,
  },
];

describe("summarizeNearbyBounties", () => {
  test("returns zero summary cleanly when no bounties match", () => {
    expect(summarizeNearbyBounties([], "60448", 50)).toEqual({
      count: 0,
      maxBountyCents: 0,
      maxPullerPayoutCents: 0,
      topBounty: null,
      zip: "60448",
      radiusMiles: 50,
    });
  });

  test("picks highest puller payout first and preserves gross max, count, and radius", () => {
    const summary = summarizeNearbyBounties(sample, "18202", 60);
    expect(summary.count).toBe(2);
    expect(summary.maxBountyCents).toBe(15000);
    expect(summary.maxPullerPayoutCents).toBe(12750);
    expect(summary.topBounty?.id).toBe("64a3c260-812a-4307-894c-eb4a8cf0c429");
    expect(summary.zip).toBe("18202");
    expect(summary.radiusMiles).toBe(60);
  });

  test("ranks by net pullerPayoutCents rather than gross bountyCents", () => {
    const summary = summarizeNearbyBounties(
      [
        {
          id: "higher-gross-lower-net",
          partName: "Wheel / Rim",
          yearMin: 2000,
          yearMax: 2005,
          make: "Ford",
          model: "Mustang",
          bountyCents: 11000,
          platformFeeCents: 3000,
          pullerPayoutCents: 8000,
          shippingCents: 3500,
          distanceMiles: 5,
        },
        {
          id: "lower-gross-higher-net",
          partName: "Oil pump plate and gears",
          yearMin: 2006,
          yearMax: 2006,
          make: "Subaru",
          model: "B9 Tribeca",
          bountyCents: 10000,
          platformFeeCents: 1500,
          pullerPayoutCents: 8500,
          shippingCents: 3500,
          distanceMiles: 20,
        },
      ],
      "60448",
      50,
    );

    expect(summary.topBounty?.id).toBe("lower-gross-higher-net");
    expect(summary.maxPullerPayoutCents).toBe(8500);
    expect(summary.maxBountyCents).toBe(11000);
  });
});
