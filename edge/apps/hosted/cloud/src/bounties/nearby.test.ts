import { PgliteClient } from "@effect/sql-pglite";
import type { SavedSearchRow } from "@junkyard-index/search/saved-search";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { createVisibility } from "../search-visibility-fixtures.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { createSearch } from "../migrations/search.ts";
import { indexRecord } from "../search/index-record.ts";
import {
  findNearbyBountiesForSavedSearches,
  summarizeNearbyBounties,
  type NearbyBountyMatch,
} from "./nearby.ts";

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

describe("findNearbyBountiesForSavedSearches (hasDonorInWatchedYardsOrStates)", () => {
  test("matches spaced/joined donors in watched yards or states while enforcing year, scope, and series guards", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createAuth;
        yield* createInventory;
        yield* createVisibility;
        yield* createBountyBoard;
        yield* createSearch;
        yield* createYardPoints;

        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
          VALUES
            ('autorecycler', 'stockbridge', 'Ez Pull N Pay Stockbridge', 'Stockbridge', 'GA', 33.54, -84.23, 1790000000000),
            ('autorecycler', 'dallas', 'Pick-n-Pull Dallas', 'Dallas', 'TX', 32.78, -96.80, 1790000000000),
            ('autorecycler', 'phoenix', 'Pull-A-Part Phoenix', 'Phoenix', 'AZ', 33.45, -112.07, 1790000000000)`;

        // Puller has no lat/lng so distance short-circuiting never runs and matching goes
        // straight through `hasDonorInWatchedYardsOrStates`.
        yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
          VALUES
            ('buyer-1', 'Buyer One', 'buyer1@example.invalid', true, now(), now()),
            ('puller-1', 'Puller One', 'puller1@example.invalid', true, now(), now())`;

        const donors = [
          {
            vin: "JT8BD68S010100001",
            year: 2002,
            make: "Lexus",
            model: "IS300",
            sourceModel: "IS300",
            trim: "300",
            locationCode: "stockbridge",
            locationName: "Ez Pull N Pay Stockbridge",
            city: "Stockbridge",
            state: "Georgia",
            stateAbbr: "GA",
          },
          {
            vin: "WBAPH5C59BA100002",
            year: 2010,
            make: "BMW",
            model: "328",
            sourceModel: "328",
            trim: "I",
            locationCode: "dallas",
            locationName: "Pick-n-Pull Dallas",
            city: "Dallas",
            state: "Texas",
            stateAbbr: "TX",
          },
          {
            vin: "1GCHK33D06F100003",
            year: 2006,
            make: "Chevrolet",
            model: "Silverado 3500",
            sourceModel: "SILVERADO 3500 PICKUP",
            trim: "LT",
            locationCode: "stockbridge",
            locationName: "Ez Pull N Pay Stockbridge",
            city: "Stockbridge",
            state: "Georgia",
            stateAbbr: "GA",
          },
          {
            vin: "1FAFP42X02F100004",
            year: 2002,
            make: "Ford",
            model: "Mustang",
            sourceModel: "MUSTANG",
            trim: "GT",
            locationCode: "phoenix",
            locationName: "Pull-A-Part Phoenix",
            city: "Phoenix",
            state: "Arizona",
            stateAbbr: "AZ",
          },
        ] as const;

        for (const d of donors) {
          const rec = indexRecord(
            {
              vin: d.vin,
              source: "autorecycler",
              year: d.year,
              make: d.make,
              model: d.model,
              source_make: d.make,
              source_model: d.sourceModel,
              color: "Silver",
              stock_number: null,
              image_url: null,
              available_date: null,
              location_code: d.locationCode,
              location_name: d.locationName,
              location_city: d.city,
              state: d.state,
              state_abbr: d.stateAbbr,
              lat: 33.54,
              lng: -84.23,
              section: null,
              row: null,
              space: null,
              details_url: null,
              parts_url: null,
              prices_url: null,
              engine: null,
              trim: d.trim,
              transmission: null,
              drive_type: null,
              first_seen_at: 1790000000000,
              first_sighting: "arrival",
              missing_since_at: null,
              missing_run_count: 0,
              observed_arrival_at: null,
            },
            {
              source: "autorecycler",
              code: d.locationCode,
              name: d.locationName,
              city: d.city,
              operator: null,
            },
          );

          yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model, trim, color,
            location_code, location_name, location_city, state, state_abbr,
            lat, lng, first_seen_at, last_seen_at
          ) VALUES (
            ${d.vin}, 'autorecycler', ${d.year}, ${d.make}, ${d.model},
            ${d.make}, ${d.sourceModel}, ${d.trim}, 'Silver',
            ${d.locationCode}, ${d.locationName}, ${d.city}, ${d.state}, ${d.stateAbbr},
            33.54, -84.23, 1790000000000, 1790000000000
          )`;

          yield* sql`INSERT INTO search.vehicle(
            vin, search_vin, source, location_code, service, make, make_aliases, year, color,
            known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
          ) VALUES (
            ${rec.vin}, ${rec.search_vin}, ${rec.source}, ${rec.location_code}, ${rec.service},
            ${rec.make}, ${rec.make_aliases}, ${rec.year}, ${rec.color}, ${rec.known},
            ${rec.arrival_ts}, ${rec.first_seen}, ${rec.alert_eligible}, ${rec.vin_tokens},
            ${rec.search_tokens}, to_tsvector('simple', ${rec.words}), ${JSON.stringify(rec.card)}::jsonb
          )`;
        }

        // Open bounties:
        // 1) Spaced "IS 300" -> matches joined IS300 in watched yard Stockbridge
        // 2) Joined "328i" -> matches spaced BMW 328 / trim I in watched state TX
        // 3) Out-of-year "IS 300" (2015-2018) -> must NOT match 2002 IS300
        // 4) "Silverado 2500" -> must NOT match Silverado 3500 in watched yard
        // 5) "Mustang" -> only sits in unwatched state AZ, must NOT match
        yield* sql`INSERT INTO bounties.bounty(
          id, buyer_user_id, buyer_display_name, status, part_name, year_min, year_max, make, model,
          destination_zip, bounty_cents, shipping_cents, platform_fee_bps, platform_fee_cents
        ) VALUES
          ('11111111-1111-4111-8111-111111111111', 'buyer-1', 'Buyer One', 'open', 'IS 300 Tail light',
           2001, 2005, 'Lexus', 'IS 300', '78701', 12000, 2000, 1500, 1800),
          ('22222222-2222-4222-8222-222222222222', 'buyer-1', 'Buyer One', 'open', '328i Headlight',
           2009, 2011, 'BMW', '328i', '78701', 10000, 2000, 1500, 1500),
          ('33333333-3333-4333-8333-333333333333', 'buyer-1', 'Buyer One', 'open', 'Wrong year IS300',
           2015, 2018, 'Lexus', 'IS 300', '78701', 15000, 2000, 1500, 2250),
          ('44444444-4444-4444-8444-444444444444', 'buyer-1', 'Buyer One', 'open', 'Silverado 2500 Grille',
           2005, 2007, 'Chevrolet', 'Silverado 2500', '78701', 14000, 2000, 1500, 2100),
          ('55555555-5555-4555-8555-555555555555', 'buyer-1', 'Buyer One', 'open', 'Unwatched AZ Mustang',
           2000, 2004, 'Ford', 'Mustang', '78701', 16000, 2000, 1500, 2400)`;

        const watchedSearches: readonly SavedSearchRow[] = [
          {
            id: "ss-1",
            name: "Stockbridge + TX",
            query: "lexus",
            filters: {
              salvageYards: ["Ez Pull N Pay Stockbridge"],
              states: ["TX"],
            },
            emailAlertsEnabled: true,
            discordAlertsEnabled: false,
          },
        ];

        const matches = yield* findNearbyBountiesForSavedSearches("puller-1", watchedSearches, 10);

        expect(matches.map((m) => m.id)).toEqual([
          "11111111-1111-4111-8111-111111111111",
          "22222222-2222-4222-8222-222222222222",
        ]);
        expect(matches.every((m) => m.distanceMiles === null)).toBe(true);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);
});
