import { describe, expect, test } from "bun:test";
import {
  matchOpenBountiesForYard,
  parseYardBountiesSlug,
  type OpenBountyCandidate,
} from "./yard-match.ts";

const sampleBounties: readonly OpenBountyCandidate[] = [
  {
    id: "a527b213-5fd6-4e98-85c5-ccc5e72081ca",
    partName: "Oil pump plate and gears",
    yearMin: 2006,
    yearMax: 2006,
    make: "Subaru",
    model: "B9 Tribeca",
    destinationLat: 40.6318,
    destinationLng: -74.5105,
    bountyCents: 10000,
    shippingCents: 3500,
  },
  {
    id: "64a3c260-812a-4307-894c-eb4a8cf0c429",
    partName: "Wheel / Rim",
    yearMin: 2000,
    yearMax: 2005,
    make: "Ford",
    model: "Mustang",
    destinationLat: 41.5342,
    destinationLng: -87.8911,
    bountyCents: 10000,
    shippingCents: 3500,
  },
];

describe("matchOpenBountiesForYard", () => {
  test("matches open bounties when matching donor vehicles sit on the yard lot", () => {
    // Harry's U-Pull It Hazle Township, PA (~82 miles from Warren, NJ)
    const matches = matchOpenBountiesForYard(
      { lat: 40.9564, lng: -76.0113 },
      [
        { year: 2006, make: "Subaru", model: "B9 Tribeca" },
        { year: 2006, make: "Subaru", model: "B9 Tribeca" },
        { year: 2012, make: "Honda", model: "Civic" },
      ],
      sampleBounties,
    );

    expect(matches).toHaveLength(1);
    expect(matches[0]?.id).toBe("a527b213-5fd6-4e98-85c5-ccc5e72081ca");
    expect(matches[0]?.matchKind).toBe("on_lot");
    expect(matches[0]?.matchingVehiclesCount).toBe(2);
  });

  test("matches nearby bounties within 50 miles even without an on-lot vehicle", () => {
    // Chicagoland yard ~20 miles from Mokena, IL
    const matches = matchOpenBountiesForYard(
      { lat: 41.7, lng: -87.65 },
      [{ year: 2015, make: "Toyota", model: "Camry" }],
      sampleBounties,
    );

    expect(matches).toHaveLength(1);
    expect(matches[0]?.id).toBe("64a3c260-812a-4307-894c-eb4a8cf0c429");
    expect(matches[0]?.matchKind).toBe("nearby");
    expect(matches[0]?.matchingVehiclesCount).toBe(0);
    expect(matches[0]?.distanceMiles).toBeLessThanOrEqual(50);
  });

  test("returns empty array when neither on-lot vehicles nor 50-mile radius match", () => {
    // Phoenix, AZ yard with unrelated inventory
    const matches = matchOpenBountiesForYard(
      { lat: 33.4484, lng: -112.074 },
      [{ year: 2018, make: "Honda", model: "Accord" }],
      sampleBounties,
    );

    expect(matches).toHaveLength(0);
  });

  test("parses valid yard bounty slugs and rejects traversal or invalid paths", () => {
    expect(parseYardBountiesSlug("/api/bounties/for-yard/harrys-u-pull-it-hazle-township")).toBe(
      "harrys-u-pull-it-hazle-township",
    );
    expect(parseYardBountiesSlug("/api/bounties/for-yard/bad/path")).toBeNull();
    expect(parseYardBountiesSlug("/api/bounties/for-yard/UPPERCASE")).toBeNull();
  });
});
