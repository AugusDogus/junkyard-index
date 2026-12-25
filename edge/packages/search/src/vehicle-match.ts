import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// The columns that counting, filtering and ordering read, without the 2 KB card
// row around them. Triggers keep it exact, so every writer of search.vehicle,
// including one that predates this table, updates it in the same transaction.
export const createVehicleMatch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE search.vehicle_match (
    arrival_ts bigint, year integer, known smallint, vin text COLLATE "C",
    source text, location_code text, service text, lat double precision, lng double precision,
    color text, drivetrain text, transmission_kind text, trim_lower text, state text,
    make_aliases text[], engine_specs text[], words tsvector
  )`;

  const copy = sql`INSERT INTO search.vehicle_match
    SELECT arrival_ts, year, known, vin, source, location_code, service,
      (card #>> '{_geoloc,lat}')::float8, (card #>> '{_geoloc,lng}')::float8, color, drivetrain,
      transmission_kind, trim_lower, lower(card->>'state'), make_aliases, engine_specs, words`;

  yield* sql`CREATE FUNCTION search.copy_vehicle_match() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'TRUNCATE' THEN
        TRUNCATE search.vehicle_match;
        RETURN NULL;
      END IF;
      IF TG_OP <> 'INSERT' THEN
        -- A session keeps its first plan. The array keeps that plan on the primary key.
        DELETE FROM search.vehicle_match WHERE vin = ANY(ARRAY(SELECT vin FROM removed));
      END IF;
      IF TG_OP <> 'DELETE' THEN
        ${copy} FROM added;
      END IF;
      RETURN NULL;
    END $$`;

  // Creating a trigger blocks writers, but not readers, until the copy commits.
  yield* sql`CREATE TRIGGER copy_inserted_match AFTER INSERT ON search.vehicle
    REFERENCING NEW TABLE AS added
    FOR EACH STATEMENT EXECUTE FUNCTION search.copy_vehicle_match()`;
  yield* sql`CREATE TRIGGER copy_updated_match AFTER UPDATE ON search.vehicle
    REFERENCING OLD TABLE AS removed NEW TABLE AS added
    FOR EACH STATEMENT EXECUTE FUNCTION search.copy_vehicle_match()`;
  yield* sql`CREATE TRIGGER copy_deleted_match AFTER DELETE ON search.vehicle
    REFERENCING OLD TABLE AS removed
    FOR EACH STATEMENT EXECUTE FUNCTION search.copy_vehicle_match()`;
  yield* sql`CREATE TRIGGER copy_truncated_match AFTER TRUNCATE ON search.vehicle
    FOR EACH STATEMENT EXECUTE FUNCTION search.copy_vehicle_match()`;

  // Publications write a yard at a time, so its rows stay together after this too.
  yield* sql`${copy} FROM search.vehicle ORDER BY source, location_code`;
  yield* sql`ALTER TABLE search.vehicle_match ADD PRIMARY KEY (vin)`;
  yield* sql`CREATE INDEX match_words ON search.vehicle_match USING gin (words)`;
  yield* sql`CREATE INDEX match_newest ON search.vehicle_match
    (known DESC, arrival_ts DESC, vin) INCLUDE (service, source, year)`;
  yield* sql`CREATE INDEX match_year ON search.vehicle_match (year)`;
  yield* sql`CREATE INDEX match_makes ON search.vehicle_match USING gin (make_aliases)`;
  yield* sql`CREATE INDEX match_trim ON search.vehicle_match (trim_lower)`;
  yield* sql`CREATE INDEX match_source ON search.vehicle_match (source, location_code)`;
  yield* sql`ANALYZE search.vehicle_match`;
});

// Production migrations run separately from the Worker deploy. The catalog row
// follows the caller's snapshot, so a visible table always holds its full copy.
export const vehicleMatchReady = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const installed =
    yield* sql`SELECT FROM pg_catalog.pg_tables WHERE schemaname='search' AND tablename='vehicle_match'`;

  return installed.length > 0;
});

/** Matches a search.vehicle_match row to its nearbyYards row. */
export const atMatchPoint = (sql: SqlClient.SqlClient) =>
  sql`source = near_source AND location_code = near_code AND service = near_service
    AND lat = near_lat AND lng = near_lng`;
