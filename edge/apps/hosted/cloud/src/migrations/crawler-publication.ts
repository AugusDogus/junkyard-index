import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createCrawlerPublication = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.yard_arrival_baseline (
    source text NOT NULL, location_code text NOT NULL, established_at bigint NOT NULL,
    PRIMARY KEY (source,location_code))`;
  yield* sql`CREATE TABLE inventory.vehicle_departure (
    vin text COLLATE "C" NOT NULL, source text NOT NULL, location_code text NOT NULL, year integer NOT NULL,
    make text NOT NULL, model text NOT NULL, available_date text, first_seen_at bigint NOT NULL,
    first_sighting text NOT NULL CHECK(first_sighting IN ('arrival','yard_backfill')), departed_at bigint NOT NULL,
    recorded_at bigint NOT NULL, PRIMARY KEY (vin,departed_at))`;
  yield* sql`CREATE INDEX vehicle_departure_yard ON inventory.vehicle_departure(source,location_code,departed_at)`;
  yield* sql`CREATE TABLE inventory.vin_decode_cache (
    pattern text PRIMARY KEY, data jsonb CHECK (jsonb_typeof(data)='object'), retry_after bigint, updated_at bigint NOT NULL)`;
  yield* sql`CREATE TABLE inventory.publication_bootstrap (
    singleton boolean PRIMARY KEY CHECK(singleton), sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
    index_version integer NOT NULL CHECK(index_version >= 0), baselines integer NOT NULL CHECK(baselines >= 0),
    departures integer NOT NULL CHECK(departures >= 0), patterns integer NOT NULL CHECK(patterns >= 0))`;
  yield* sql`CREATE TABLE inventory.crawl_publication (
    source text NOT NULL, yard text NOT NULL, day date NOT NULL, started_at bigint NOT NULL,
    digest text NOT NULL CHECK(digest ~ '^[0-9a-f]{64}$'), accepted integer NOT NULL CHECK(accepted > 0),
    observed integer NOT NULL CHECK(observed >= accepted), PRIMARY KEY(source,yard,day),
    FOREIGN KEY(source,yard) REFERENCES inventory.yard(source,code))`;
});
