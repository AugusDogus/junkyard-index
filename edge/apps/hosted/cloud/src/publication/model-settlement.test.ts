import { PgliteClient } from "@effect/sql-pglite";
import { PublishedVehicle, type VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { DAY_MS } from "@junkyard-index/inventory/yard-freshness";
import { matchAlert } from "@junkyard-index/search/alert-match";
import { vehicleSelection } from "@junkyard-index/search";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { bountyVehicleSelection } from "../bounties/bounty-search.ts";
import { listBountyBoard } from "../bounties/store.ts";
import { createVisibilityTables } from "../search-visibility-fixtures.ts";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import type { CensusVehicle, CensusYard } from "./contracts.ts";
import { reconcileYardInventory } from "./reconcile-yard.ts";

const DAY_0 = Date.parse("2026-12-19T12:00:00Z");
const DAY_1 = DAY_0 + DAY_MS;
const DAY_2 = DAY_1 + DAY_MS;
const DAY_3 = DAY_2 + DAY_MS;
const HOUR_MS = 3_600_000;

const STOCKBRIDGE_YARD: CensusYard = {
  source: "autorecycler",
  code: "stockbridge",
  name: "Ez Pull N Pay Stockbridge",
  operator: "Ez Pull N Pay",
  address: "100 Highway 42",
  city: "Stockbridge",
  state: "GA",
  postalCode: "30281",
  lat: 33.54,
  lng: -84.23,
  websiteUrl: "https://example.invalid/stockbridge",
  phone: null,
  email: null,
};

const HOXIE_YARD: CensusYard = {
  source: "pratt",
  code: "hoxie",
  name: "Pratts Auto",
  operator: "Pratts Auto",
  address: "200 Main St",
  city: "Hoxie",
  state: "AR",
  postalCode: "72433",
  lat: 36.05,
  lng: -90.97,
  websiteUrl: "https://example.invalid/hoxie",
  phone: null,
  email: null,
};

function makeYardVehicle(
  yard: CensusYard,
  overrides: Pick<CensusVehicle, "vin" | "year" | "make" | "model" | "availableDate">,
): CensusVehicle {
  return {
    source: yard.source,
    vin: overrides.vin,
    year: overrides.year,
    make: overrides.make,
    model: overrides.model,
    color: "White",
    stockNumber: `STK-${overrides.vin.slice(-5)}`,
    imageUrl: null,
    availableDate: overrides.availableDate,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.state === "GA" ? "Georgia" : "Arkansas",
    stateAbbr: yard.state,
    lat: yard.lat ?? 0,
    lng: yard.lng ?? 0,
    section: null,
    row: null,
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

const createTables = Effect.gen(function* () {
  yield* createInventory;
  yield* createSearch;
  yield* createYardPoints;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createVisibilityTables;
  yield* createVehicleObservation;
  yield* createAuth;
  yield* createBountyBoard;
  yield* addOfferDeliveryMethod;
});

test("reconcileYardInventory settles shortened models end-to-end with zero false alerts on rename night and preserves Mazda B-Series searchability", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createTables;

      yield* sql`INSERT INTO auth."user"(id, name, email) VALUES ('buyer', 'Buyer', 'buyer@example.invalid')`;
      yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
        VALUES (true, repeat('a', 64), 12, 2, 0, 0)
        ON CONFLICT (singleton) DO UPDATE SET index_version = 12`;

      // Pre-establish yard arrival baselines before Day 1 so Day 1 vehicles are recorded as arrivals.
      yield* sql`INSERT INTO inventory.yard_arrival_baseline(source, location_code, established_at)
        VALUES
          (${STOCKBRIDGE_YARD.source}, ${STOCKBRIDGE_YARD.code}, ${DAY_0}),
          (${HOXIE_YARD.source}, ${HOXIE_YARD.code}, ${DAY_0})`;

      const stockbridgeMark = makeYardVehicle(STOCKBRIDGE_YARD, {
        vin: "1LNFM91V7WY634229",
        year: 1998,
        make: "Lincoln",
        model: "Mark",
        availableDate: "2026-12-20",
      });

      const stockbridgeRam = makeYardVehicle(STOCKBRIDGE_YARD, {
        vin: "1D7HA16K22J100001",
        year: 2002,
        make: "Dodge",
        model: "Ram",
        availableDate: "2026-12-20",
      });

      const stockbridgeMazda = makeYardVehicle(STOCKBRIDGE_YARD, {
        vin: "JM2UF1131K0100001",
        year: 1989,
        make: "Mazda",
        model: "B2200",
        availableDate: "2026-12-20",
      });

      const hoxieMark = makeYardVehicle(HOXIE_YARD, {
        vin: "1LNFM91V6WY677279",
        year: 1998,
        make: "Lincoln",
        model: "MARK SERIES",
        availableDate: "2026-12-20",
      });

      const publishYard = (yard: CensusYard, vehicles: readonly CensusVehicle[], claimMs: number) =>
        sql.withTransaction(
          reconcileYardInventory(
            {
              yards: [yard],
              vehicles,
              observedVins: vehicles.map((v) => v.vin),
            },
            claimMs,
            { source: yard.source, code: yard.code, keepsOwner: () => false },
          ),
        );

      // Day 1: publish raw yard listings before VIN decode settlement data is available.
      yield* publishYard(
        STOCKBRIDGE_YARD,
        [stockbridgeMark, stockbridgeRam, stockbridgeMazda],
        DAY_1,
      );
      yield* publishYard(HOXIE_YARD, [hoxieMark], DAY_1);

      const day1Rows = yield* sql<{
        vin: string;
        model: string;
        first_seen_at: string;
        first_sighting: string;
      }>`SELECT vin, model, first_seen_at::text, first_sighting FROM inventory.vehicle ORDER BY vin`;

      expect(day1Rows).toEqual([
        {
          vin: "1D7HA16K22J100001",
          model: "Ram",
          first_seen_at: String(DAY_1),
          first_sighting: "arrival",
        },
        {
          vin: "1LNFM91V6WY677279",
          model: "MARK SERIES",
          first_seen_at: String(DAY_1),
          first_sighting: "arrival",
        },
        {
          vin: "1LNFM91V7WY634229",
          model: "Mark",
          first_seen_at: String(DAY_1),
          first_sighting: "arrival",
        },
        {
          vin: "JM2UF1131K0100001",
          model: "B2200",
          first_seen_at: String(DAY_1),
          first_sighting: "arrival",
        },
      ]);

      // Day 2 ("rename night"): VIN decode cache entries are now present and yards republish the
      // exact same raw listings. Models settle while preserving source_model and first_seen_at.
      const cacheEntries: ReadonlyArray<readonly [string, number, typeof VinDecode.Type]> = [
        [
          "1LNFM91V7WY634229",
          1998,
          { make: "Lincoln", model: "Mark", year: 1998, series: "VIII", trim: "Base" },
        ],
        [
          "1LNFM91V6WY677279",
          1998,
          { make: "Lincoln", model: "Mark", year: 1998, series: "VIII", trim: "Base" },
        ],
        [
          "1LNFM92VXWY625748",
          1998,
          { make: "Lincoln", model: "Mark", year: 1998, series: "VIII", trim: "LSC" },
        ],
        [
          "1D7HA16K22J100001",
          2002,
          { make: "Dodge", model: "Ram", year: 2002, series: "1500", trim: null },
        ],
        [
          "JM2UF1131K0100001",
          1989,
          { make: "Mazda", model: "B-Series", year: 1989, series: "B2200", trim: "Short Bed" },
        ],
      ];

      for (const [vin, year, decode] of cacheEntries) {
        const pattern = PublishedVehicle.pattern(vin, year);
        expect(pattern).not.toBeNull();

        if (!pattern) continue;

        yield* sql`INSERT INTO inventory.vin_decode_cache(pattern, data, updated_at)
          VALUES (${pattern}, ${JSON.stringify(decode)}::jsonb, ${DAY_2})
          ON CONFLICT (pattern) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`;
      }

      yield* publishYard(
        STOCKBRIDGE_YARD,
        [stockbridgeMark, stockbridgeRam, stockbridgeMazda],
        DAY_2,
      );
      yield* publishYard(HOXIE_YARD, [hoxieMark], DAY_2);

      const day2Rows = yield* sql<{
        vin: string;
        model: string;
        source_model: string | null;
        first_seen_at: string;
        first_sighting: string;
      }>`SELECT vin, model, source_model, first_seen_at::text, first_sighting FROM inventory.vehicle ORDER BY vin`;

      expect(day2Rows).toEqual([
        {
          vin: "1D7HA16K22J100001",
          model: "Ram 1500",
          source_model: "Ram",
          first_seen_at: String(DAY_1),
          first_sighting: "arrival",
        },
        {
          vin: "1LNFM91V6WY677279",
          model: "Mark VIII",
          source_model: "MARK SERIES",
          first_seen_at: String(DAY_1),
          first_sighting: "arrival",
        },
        {
          vin: "1LNFM91V7WY634229",
          model: "Mark VIII",
          source_model: "Mark",
          first_seen_at: String(DAY_1),
          first_sighting: "arrival",
        },
        {
          vin: "JM2UF1131K0100001",
          model: "B-Series",
          source_model: "B2200",
          first_seen_at: String(DAY_1),
          first_sighting: "arrival",
        },
      ]);

      // Normal search matches both settled Lincoln Mark VIII vehicles and still matches yard wording.
      const markViiiSearch = yield* vehicleSelection({
        terms: ["lincoln", "mark", "viii"],
        makes: [],
        models: [],
        yardNames: [],
        service: null,
        earliestArrival: null,
        minimumYear: 1993,
        maximumYear: 1998,
        page: 0,
        hitsPerPage: 20,
      });

      const markViiiHits = yield* sql<{
        vin: string;
      }>`SELECT vin FROM search.vehicle ${markViiiSearch.where} ORDER BY vin`;

      expect(markViiiHits.map((r) => r.vin)).toEqual(["1LNFM91V6WY677279", "1LNFM91V7WY634229"]);

      const markSeriesSearch = yield* vehicleSelection({
        terms: ["lincoln", "mark", "series"],
        makes: [],
        models: [],
        yardNames: [],
        service: null,
        earliestArrival: null,
        minimumYear: 1993,
        maximumYear: 1998,
        page: 0,
        hitsPerPage: 20,
      });

      const markSeriesHits = yield* sql<{
        vin: string;
      }>`SELECT vin FROM search.vehicle ${markSeriesSearch.where}`;

      expect(markSeriesHits.map((r) => r.vin)).toEqual(["1LNFM91V6WY677279"]);

      // Mazda B-Series stays searchable by both family name ("B-Series") and yard code ("B2200").
      const mazdaFamilySearch = yield* vehicleSelection({
        terms: ["mazda", "b", "series"],
        makes: [],
        models: [],
        yardNames: [],
        service: null,
        earliestArrival: null,
        minimumYear: 1986,
        maximumYear: 1993,
        page: 0,
        hitsPerPage: 20,
      });

      const mazdaFamilyHits = yield* sql<{
        vin: string;
      }>`SELECT vin FROM search.vehicle ${mazdaFamilySearch.where}`;

      expect(mazdaFamilyHits.map((r) => r.vin)).toEqual(["JM2UF1131K0100001"]);

      const mazdaB2200Search = yield* vehicleSelection({
        terms: ["mazda", "b2200"],
        makes: [],
        models: [],
        yardNames: [],
        service: null,
        earliestArrival: null,
        minimumYear: 1986,
        maximumYear: 1993,
        page: 0,
        hitsPerPage: 20,
      });

      const mazdaB2200Hits = yield* sql<{
        vin: string;
      }>`SELECT vin FROM search.vehicle ${mazdaB2200Search.where}`;

      expect(mazdaB2200Hits.map((r) => r.vin)).toEqual(["JM2UF1131K0100001"]);

      // Bounty donor & puller selection matches both Stockbridge, GA and Hoxie, AR Mark VIII donors.
      const bountySel = yield* bountyVehicleSelection({
        yearMin: 1993,
        yearMax: 1998,
        make: "Lincoln",
        model: "Mark VIII",
      });

      const bountyDonors = yield* sql<{
        vin: string;
        location_city: string;
        state_abbr: string;
      }>`SELECT vin, card->>'locationCity' AS location_city, card->>'stateAbbr' AS state_abbr
        FROM search.vehicle ${bountySel.where} ORDER BY vin`;

      expect(bountyDonors).toEqual([
        { vin: "1LNFM91V6WY677279", location_city: "Hoxie", state_abbr: "AR" },
        { vin: "1LNFM91V7WY634229", location_city: "Stockbridge", state_abbr: "GA" },
      ]);

      yield* sql`INSERT INTO bounties.bounty(
          buyer_user_id, buyer_display_name, part_name, year_min, year_max, make, model,
          destination_zip, bounty_cents, platform_fee_cents
        ) VALUES ('buyer', 'Buyer', 'HID Headlight', 1993, 1998, 'Lincoln', 'Mark VIII', '78701', 20000, 3000)`;

      const board = yield* listBountyBoard({ status: "open" }, null);
      expect(board.bounties[0]?.matchingDonorCount).toBe(2);

      // Saved-search alert matcher emits 0 false alerts on rename night for both Mark VIII and Ram 1500.
      const renameNightMarkAlert = yield* matchAlert({
        query: "Lincoln Mark VIII",
        filters: {},
        hiddenSources: [],
        lastCheckedAtMs: DAY_1 + HOUR_MS,
        checkedThroughMs: DAY_2 + HOUR_MS,
      });

      expect(renameNightMarkAlert.matchedCount).toBe(0);

      const renameNightRamAlert = yield* matchAlert({
        query: "Dodge Ram 1500",
        filters: {},
        hiddenSources: [],
        lastCheckedAtMs: DAY_1 + HOUR_MS,
        checkedThroughMs: DAY_2 + HOUR_MS,
      });

      expect(renameNightRamAlert.matchedCount).toBe(0);

      // Day 3: a genuinely new 1998 Lincoln Mark (raw yard model "Mark") arrives at Stockbridge, GA.
      const newMark = makeYardVehicle(STOCKBRIDGE_YARD, {
        vin: "1LNFM92VXWY625748",
        year: 1998,
        make: "Lincoln",
        model: "Mark",
        availableDate: "2026-12-22",
      });

      yield* publishYard(
        STOCKBRIDGE_YARD,
        [stockbridgeMark, stockbridgeRam, stockbridgeMazda, newMark],
        DAY_3,
      );

      const nextDayMarkAlert = yield* matchAlert({
        query: "Lincoln Mark VIII",
        filters: {},
        hiddenSources: [],
        lastCheckedAtMs: DAY_2 + HOUR_MS,
        checkedThroughMs: DAY_3 + HOUR_MS,
      });

      expect(nextDayMarkAlert.matchedCount).toBe(1);
      expect(nextDayMarkAlert.vehicles.map((v) => v.vin)).toEqual(["1LNFM92VXWY625748"]);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
