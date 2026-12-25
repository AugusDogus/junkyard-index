import { addPackedSearchCards } from "../src/packed-card.ts";
import { indexGuestPhraseFields } from "../src/phrase-index.ts";
import { createYardPoints } from "../src/yard-point.ts";
import { createVehicleMatch } from "../src/vehicle-match.ts";
import { projectVehicle, type Vehicle } from "@junkyard-index/inventory";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const checkedSecond = 1_790_000_000;

export function fixture(number: number, fields: Partial<typeof Vehicle.Type>) {
  const vin = "1TEST0000" + String(number).padStart(8, "0");

  return projectVehicle(
    {
      vin,
      source: "ipullupull",
      year: 2017,
      make: "Audi",
      model: "SQ5",
      source_make: null,
      source_model: null,
      color: "Red",
      stock_number: null,
      image_url: null,
      available_date: null,
      location_code: "example",
      location_name: "Example Yard",
      location_city: "Example",
      state: "Iowa",
      state_abbr: "IA",
      lat: 41,
      lng: -93,
      section: null,
      row: null,
      space: null,
      details_url: null,
      parts_url: null,
      prices_url: null,
      engine: null,
      trim: null,
      transmission: null,
      first_seen_at: checkedSecond * 1000,
      first_sighting: "arrival",
      missing_since_at: null,
      missing_run_count: 0,
      observed_arrival_at: (checkedSecond - number) * 1000,
      ...fields,
    },
    undefined,
  );
}

export const records = [
  fixture(1, {
    source_model: "Audi SQ5",
    source_make: "Legacy Motors",
    observed_arrival_at: (checkedSecond - 30) * 1000,
  }),
  fixture(2, { lat: 41.3 }),
  fixture(3, { model: "S5", source: "allied", observed_arrival_at: checkedSecond * 1000 }),
  fixture(4, { model: "Q5", source: "pullnsave", first_sighting: "yard_backfill" }),
  fixture(5, { model: "A3", missing_since_at: checkedSecond * 1000 }),
  fixture(6, { model: "A4", missing_run_count: 1 }),
  fixture(7, { model: "A6", first_seen_at: (checkedSecond + 1) * 1000 }),
  fixture(8, { model: "A8", first_seen_at: (checkedSecond - 1) * 1000, observed_arrival_at: null }),
  ...[-1, 0, 24, 48, 168, 169].map((hours, i) =>
    fixture(300 + i, {
      make: "Volvo",
      model: "XC60",
      observed_arrival_at: (checkedSecond - hours * 3600) * 1000,
    }),
  ),
  ...Array.from({ length: 122 }, (_, i) =>
    fixture(100 + i, {
      make: i % 2 ? "Toyota" : "Ford",
      model: i % 2 ? "Camry" : "Focus",
      year: 2015 + (i % 5),
      source: i % 3 === 0 ? "allied" : "pullnsave",
      location_name: i % 3 === 0 ? "East Yard" : "West Yard",
      observed_arrival_at: (checkedSecond - (i % 11)) * 1000,
    }),
  ),
];

export const seedInventory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA search`;
  yield* sql`CREATE TABLE search.vehicle AS
    SELECT card->>'vin' COLLATE "C" AS vin, upper(card->>'vin') COLLATE "C" AS search_vin,
      card->>'source' AS source, card->>'locationCode' AS location_code, card->>'make' AS make, card->>'color' AS color,
      (card->>'year')::int AS year, card->>'yardServiceType' AS service,
      (card->>'arrivalDateKnown')::int AS known, (card->>'availableDateTs')::bigint AS arrival_ts,
      (card->>'firstSeenAt')::bigint AS first_seen, card->>'firstSighting' = 'arrival' AS alert_eligible,
      ARRAY(SELECT lower(a) FROM jsonb_array_elements_text(card->'makeAliases') a) AS make_aliases,
      ARRAY(SELECT jsonb_array_elements_text(card->'vinPositionTokens')) AS vin_tokens,
      ARRAY(SELECT jsonb_array_elements_text(card->'searchTokens')) AS search_tokens,
      to_tsvector('simple', concat_ws(' ',card->>'make',card->>'model',card->>'sourceModel',
        card->>'sourceMake',card->>'year',card->>'color')) AS words, card,
      card->>'drivetrain' AS drivetrain,
      card->>'transmissionKind' AS transmission_kind,
      ARRAY(SELECT jsonb_array_elements_text(card->'engineSpecs')) AS engine_specs,
      card->>'trimLower' AS trim_lower
    FROM jsonb_array_elements(${JSON.stringify(records)}::jsonb) AS card`;
  yield* sql`ALTER TABLE search.vehicle ALTER COLUMN engine_specs SET DEFAULT '{}'`;
  yield* sql`ALTER TABLE search.vehicle ALTER COLUMN location_code SET DEFAULT 'example'`;
  yield* addPackedSearchCards;
  yield* indexGuestPhraseFields;
  yield* createYardPoints;
  yield* createVehicleMatch;
  yield* sql`CREATE TABLE search.facet_count AS SELECT source,location_code,service,make,count(*)::int AS vehicles FROM search.vehicle GROUP BY source,location_code,service,make`;
  yield* sql`CREATE TABLE search.default_count_receipt (singleton boolean PRIMARY KEY, valid boolean NOT NULL, groups jsonb)`;
  yield* sql`INSERT INTO search.default_count_receipt
    SELECT true,true,jsonb_agg(to_jsonb(f)) FROM (
      SELECT source,service,sum(vehicles) AS vehicles FROM search.facet_count GROUP BY source,service
    ) f`;
});
