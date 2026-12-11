import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createSearch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA search`;
  yield* sql`CREATE TABLE search.vehicle (
    vin text COLLATE "C" PRIMARY KEY REFERENCES inventory.vehicle(vin) ON DELETE CASCADE,
    search_vin text COLLATE "C" NOT NULL,
    source text NOT NULL, location_code text NOT NULL,
    service text NOT NULL CHECK (service IN ('unknown','both','self_service','full_service')),
    make text NOT NULL, make_aliases text[] NOT NULL,
    year integer NOT NULL, color text,
    known smallint NOT NULL CHECK (known IN (0,1)), arrival_ts bigint NOT NULL,
    first_seen bigint NOT NULL, alert_eligible boolean NOT NULL,
    vin_tokens text[] NOT NULL, search_tokens text[] NOT NULL, words tsvector NOT NULL,
    card jsonb NOT NULL CHECK (jsonb_typeof(card) = 'object' AND card ? 'objectID' AND card->>'objectID' = vin),
    FOREIGN KEY (source, location_code) REFERENCES inventory.yard(source, code)
  )`;
  yield* sql`CREATE INDEX vin_prefix ON search.vehicle (search_vin)`;
  yield* sql`CREATE INDEX newest ON search.vehicle (known DESC, arrival_ts DESC, vin)`;
  yield* sql`CREATE INDEX newest_yard ON search.vehicle (source, location_code, known DESC, arrival_ts DESC, vin)`;
  yield* sql`CREATE INDEX newest_service ON search.vehicle (service, known DESC, arrival_ts DESC, vin)`;
  yield* sql`CREATE INDEX newest_make ON search.vehicle (make, known DESC, arrival_ts DESC, vin)`;
  yield* sql`CREATE INDEX newest_year ON search.vehicle (year, known DESC, arrival_ts DESC, vin)`;
  yield* sql`CREATE INDEX newest_color ON search.vehicle (color, known DESC, arrival_ts DESC, vin) WHERE color IS NOT NULL`;
  yield* sql`CREATE INDEX alert_arrivals ON search.vehicle (first_seen, vin) WHERE alert_eligible`;
  yield* sql`CREATE INDEX exact_make ON search.vehicle USING gin (make_aliases)`;
  yield* sql`CREATE INDEX vin_positions ON search.vehicle USING gin (vin_tokens)`;
  yield* sql`CREATE INDEX exact_terms ON search.vehicle USING gin (search_tokens)`;
  yield* sql`CREATE INDEX words ON search.vehicle USING gin (words)`;
  yield* sql`CREATE TABLE search.facet_count (
    source text NOT NULL, location_code text NOT NULL, service text NOT NULL,
    make text NOT NULL, make_aliases text[] NOT NULL, year integer NOT NULL, color text,
    vehicles integer NOT NULL CHECK (vehicles > 0),
    UNIQUE NULLS NOT DISTINCT (source, location_code, service, make, make_aliases, year, color),
    FOREIGN KEY (source, location_code) REFERENCES inventory.yard(source, code)
  )`;
  yield* sql`CREATE INDEX facet_make ON search.facet_count USING gin (make_aliases)`;
});
