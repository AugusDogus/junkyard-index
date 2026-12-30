import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import {
  matchOpenBountiesForYard,
  parseYardBountiesSlug,
  readOpenBountyCandidates,
  readOpenBountyCandidatesOption,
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
    platformFeeCents: 1500,
    pullerPayoutCents: 8500,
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
    platformFeeCents: 1500,
    pullerPayoutCents: 8500,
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
    expect(matches[0]?.bountyCents).toBe(10000);
    expect(matches[0]?.platformFeeCents).toBe(1500);
    expect(matches[0]?.pullerPayoutCents).toBe(8500);
    expect(matches[0]?.shippingCents).toBe(3500);
  });

  test("sorts matched bounties by pullerPayoutCents descending instead of gross bountyCents", () => {
    const matches = matchOpenBountiesForYard(
      { lat: 40.9564, lng: -76.0113 },
      [
        { year: 2006, make: "Subaru", model: "B9 Tribeca" },
        { year: 2003, make: "Ford", model: "Mustang" },
      ],
      [
        {
          id: "higher-gross-lower-net",
          partName: "Wheel / Rim",
          yearMin: 2000,
          yearMax: 2005,
          make: "Ford",
          model: "Mustang",
          destinationLat: 40.9564,
          destinationLng: -76.0113,
          bountyCents: 11000,
          platformFeeCents: 3000,
          pullerPayoutCents: 8000,
          shippingCents: 3500,
        },
        {
          id: "lower-gross-higher-net",
          partName: "Oil pump plate and gears",
          yearMin: 2006,
          yearMax: 2006,
          make: "Subaru",
          model: "B9 Tribeca",
          destinationLat: 40.9564,
          destinationLng: -76.0113,
          bountyCents: 10000,
          platformFeeCents: 1500,
          pullerPayoutCents: 8500,
          shippingCents: 3500,
        },
      ],
    );

    expect(matches.map((item) => item.id)).toEqual([
      "lower-gross-higher-net",
      "higher-gross-lower-net",
    ]);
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
    expect(matches[0]?.pullerPayoutCents).toBe(8500);
  });

  test("matches make nicknames, trims, and split model codes via shared search tokens without false positives", () => {
    const matches = matchOpenBountiesForYard(
      { lat: 39.686, lng: -74.995 },
      [
        { year: 2007, make: "Mercedes-Benz", model: "C-Class", trim: "C230" },
        { year: 2007, make: "Mercedes-Benz", model: "C-Class", trim: null, source_model: "C230" },
        { year: 2007, make: "Mercedes-Benz", model: "C-Class", trim: "C300" },
        { year: 2007, make: "Mercedes-Benz", model: "GLC-Class", trim: null },
        { year: 1995, make: "Chevrolet", model: "C/K 1500", trim: null },
        { year: 2015, make: "Ford", model: "F-150", trim: "XLT" },
        { year: 2002, make: "Lexus", model: "ES300", trim: "300" },
        { year: 2011, make: "BMW", model: "328i", trim: null },
        { year: 1992, make: "Mercedes-Benz", model: "300E", trim: null },
        { year: 1995, make: "Mercedes-Benz", model: "E 300", source_model: "E 300", trim: null },
        {
          year: 1995,
          make: "Mercedes-Benz",
          model: "E-Class",
          source_model: "E-CLASS",
          trim: "300",
        },
        {
          year: 1993,
          make: "Mercedes-Benz",
          model: "E-Class",
          source_model: "E-CLASS",
          trim: "300E",
        },
        {
          year: 1991,
          make: "Mercedes-Benz",
          model: "SL-Class",
          source_model: "SL-CLASS",
          trim: "500SL",
        },
        { year: 1994, make: "Mercedes-Benz", model: "SL 500", source_model: "SL 500", trim: null },
        {
          year: 1994,
          make: "Mercedes-Benz",
          model: "SL-Class",
          source_model: "SL-CLASS",
          trim: "500",
        },
      ],
      [
        {
          id: "b-c230",
          partName: "Tail light",
          yearMin: 2007,
          yearMax: 2007,
          make: "Mercedes",
          model: "C230",
          destinationLat: 40.0,
          destinationLng: -75.0,
          bountyCents: 8000,
          platformFeeCents: 1200,
          pullerPayoutCents: 6800,
          shippingCents: 2000,
        },
        {
          id: "b-k1500",
          partName: "Hose",
          yearMin: 1995,
          yearMax: 1995,
          make: "Chevy",
          model: "K1500",
          destinationLat: 30.0,
          destinationLng: -97.0,
          bountyCents: 4000,
          platformFeeCents: 600,
          pullerPayoutCents: 3400,
          shippingCents: 2000,
        },
        {
          id: "b-f150",
          partName: "Mirror",
          yearMin: 2015,
          yearMax: 2015,
          make: "Ford",
          model: "F150",
          destinationLat: 34.0,
          destinationLng: -118.0,
          bountyCents: 6000,
          platformFeeCents: 900,
          pullerPayoutCents: 5100,
          shippingCents: 2000,
        },
        {
          id: "b-es300-spaced",
          partName: "Alternator",
          yearMin: 2000,
          yearMax: 2003,
          make: "Lexus",
          model: "ES 300",
          destinationLat: 34.0,
          destinationLng: -118.0,
          bountyCents: 5000,
          platformFeeCents: 750,
          pullerPayoutCents: 4250,
          shippingCents: 2000,
        },
        {
          id: "b-328i-spaced",
          partName: "Headlight",
          yearMin: 2009,
          yearMax: 2012,
          make: "BMW",
          model: "328 i",
          destinationLat: 34.0,
          destinationLng: -118.0,
          bountyCents: 4500,
          platformFeeCents: 675,
          pullerPayoutCents: 3825,
          shippingCents: 2000,
        },
        {
          id: "b-300e",
          partName: "Cluster",
          yearMin: 1990,
          yearMax: 1996,
          make: "Mercedes-Benz",
          model: "300E",
          destinationLat: 34.0,
          destinationLng: -118.0,
          bountyCents: 4200,
          platformFeeCents: 630,
          pullerPayoutCents: 3570,
          shippingCents: 2000,
        },
        {
          id: "b-500sl",
          partName: "Hardtop latch",
          yearMin: 1990,
          yearMax: 1996,
          make: "Mercedes-Benz",
          model: "500SL",
          destinationLat: 34.0,
          destinationLng: -118.0,
          bountyCents: 4100,
          platformFeeCents: 615,
          pullerPayoutCents: 3485,
          shippingCents: 2000,
        },
      ],
      7,
    );

    expect(matches.map((m) => [m.id, m.matchingVehiclesCount])).toEqual([
      ["b-c230", 2],
      ["b-f150", 1],
      ["b-es300-spaced", 1],
      ["b-328i-spaced", 1],
      ["b-300e", 2],
      ["b-500sl", 1],
      ["b-k1500", 1],
    ]);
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

  test("readOpenBountyCandidates selects platform_fee_cents and derives net pullerPayoutCents", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createAuth;
        yield* createBountyBoard;
        yield* addOfferDeliveryMethod;
        yield* createBountyProblems;

        yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
          VALUES ('buyer-1', 'Rob Buyer', 'rob@example.invalid', true, now(), now())`;

        yield* sql`INSERT INTO bounties.bounty(
          id, buyer_user_id, buyer_display_name, status, part_name, year_min, year_max, make, model,
          destination_zip, destination_city, destination_state, destination_lat, destination_lng,
          delivery_preference, bounty_cents, shipping_cents, platform_fee_bps, platform_fee_cents
        ) VALUES (
          'a527b213-5fd6-4e98-85c5-ccc5e72081ca', 'buyer-1', 'Rob Buyer', 'open', 'Oil pump plate and gears',
          2006, 2006, 'Subaru', 'B9 Tribeca',
          '78201', 'San Antonio', 'TX', 29.4241, -98.4936,
          'ship_to_me', 10000, 3500, 1500, 1500
        )`;

        const candidates = yield* readOpenBountyCandidates;

        expect(candidates).toHaveLength(1);
        expect(candidates[0]?.bountyCents).toBe(10000);
        expect(candidates[0]?.platformFeeCents).toBe(1500);
        expect(candidates[0]?.pullerPayoutCents).toBe(8500);
        expect(candidates[0]?.shippingCents).toBe(3500);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("readOpenBountyCandidatesOption distinguishes verified empty reads from failed DB reads", async () => {
    const emptyResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* createAuth;
        yield* createBountyBoard;
        yield* addOfferDeliveryMethod;
        yield* createBountyProblems;

        return yield* readOpenBountyCandidatesOption;
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    expect(Option.isSome(emptyResult)).toBe(true);
    expect(Option.getOrElse(emptyResult, () => [])).toEqual([]);

    const failedResult = await Effect.runPromise(
      readOpenBountyCandidatesOption.pipe(Effect.provide(PgliteClient.layer({}))),
    );

    expect(Option.isNone(failedResult)).toBe(true);
  });
});
