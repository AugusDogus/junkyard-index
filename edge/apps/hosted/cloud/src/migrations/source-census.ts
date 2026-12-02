import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createSourceCensus = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.source_census_baseline (
    source text PRIMARY KEY, source_run_id text NOT NULL, published_at bigint NOT NULL CHECK(published_at>0),
    accepted integer NOT NULL CHECK(accepted>0), yard_counts jsonb NOT NULL CHECK(jsonb_typeof(yard_counts)='array'), sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'))`;
  yield* sql`CREATE TABLE inventory.source_census (
    source text NOT NULL, day date NOT NULL, run_id text NOT NULL, closure_sha256 text NOT NULL CHECK(closure_sha256 ~ '^[a-f0-9]{64}$'),
    plan jsonb NOT NULL CHECK(jsonb_typeof(plan)='object'), receipt jsonb CHECK(jsonb_typeof(receipt)='object'),
    PRIMARY KEY(source,day,run_id), UNIQUE(source,run_id))`;
  yield* sql`CREATE UNIQUE INDEX one_source_publication_per_day ON inventory.source_census(source,day)
    WHERE receipt IS NOT NULL`;
  yield* sql`CREATE TABLE inventory.source_census_part (
    source text NOT NULL, day date NOT NULL, run_id text NOT NULL, ordinal integer NOT NULL CHECK(ordinal>=0),
    reported_duplicates integer NOT NULL CHECK(reported_duplicates>=0),
    raw integer NOT NULL CHECK(raw>=0), processed integer NOT NULL CHECK(processed>=0), rejected integer NOT NULL CHECK(rejected>=0),
    sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'), PRIMARY KEY(source,day,run_id,ordinal),
    FOREIGN KEY(source,day,run_id) REFERENCES inventory.source_census ON DELETE CASCADE)`;
  yield* sql`CREATE TABLE inventory.source_census_yard (
    source text NOT NULL, day date NOT NULL, run_id text NOT NULL, code text NOT NULL, ordinal integer NOT NULL,
    data jsonb NOT NULL CHECK(jsonb_typeof(data)='object'), PRIMARY KEY(source,day,run_id,code),
    FOREIGN KEY(source,day,run_id) REFERENCES inventory.source_census ON DELETE CASCADE)`;
  yield* sql`CREATE TABLE inventory.source_census_vehicle (
    source text NOT NULL, day date NOT NULL, run_id text NOT NULL, vin text COLLATE "C" NOT NULL, code text NOT NULL,
    ordinal integer NOT NULL, position integer NOT NULL, arrival_ms bigint, data jsonb NOT NULL CHECK(jsonb_typeof(data)='object'),
    PRIMARY KEY(source,day,run_id,vin), FOREIGN KEY(source,day,run_id) REFERENCES inventory.source_census ON DELETE CASCADE)`;
  yield* sql`CREATE INDEX source_census_vehicle_yard ON inventory.source_census_vehicle(source,day,run_id,code,vin)`;
  yield* sql`CREATE TABLE inventory.source_census_observation (
    source text NOT NULL, day date NOT NULL, run_id text NOT NULL, vin text COLLATE "C" NOT NULL, code text NOT NULL,
    PRIMARY KEY(source,day,run_id,vin,code), FOREIGN KEY(source,day,run_id) REFERENCES inventory.source_census ON DELETE CASCADE)`;
  yield* sql`CREATE TABLE inventory.source_census_published_yard (
    source text NOT NULL, day date NOT NULL, run_id text NOT NULL, code text NOT NULL, disposition text NOT NULL
    CHECK(disposition IN ('accepted','preserved')), accepted integer NOT NULL CHECK(accepted>=0), observed integer NOT NULL CHECK(observed>=accepted),
    PRIMARY KEY(source,day,code), FOREIGN KEY(source,day,run_id) REFERENCES inventory.source_census)`;
});

// Serving CrawlBudget applied 34 and 35 on a branch without migration 33.
// The migrator skips earlier IDs. Install the census tables after those IDs
// when this database has not seen the independent publisher migration.
export const catchUpSourceCensus = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const relations = yield* sql`SELECT name FROM unnest(ARRAY[
    'source_census_baseline', 'source_census', 'source_census_part', 'source_census_yard',
    'source_census_vehicle', 'source_census_observation', 'source_census_published_yard'
  ]) AS name WHERE to_regclass('inventory.' || name) IS NOT NULL`;

  if (relations.length === 0) yield* createSourceCensus;
  else if (relations.length !== 7)
    return yield* Effect.die(new Error("The existing source census schema is incomplete."));
});
