import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createDefaultCountReceipt = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE search.default_count_receipt (
    singleton boolean PRIMARY KEY CHECK (singleton), valid boolean NOT NULL, groups jsonb,
    CHECK (valid = (groups IS NOT NULL)),
    CHECK (groups IS NULL OR (jsonb_typeof(groups)='array' AND jsonb_array_length(groups)>0))
  )`;

  // Changing either input in an unrecognized transaction must make readers
  // use vehicle counts. Statement triggers also cover FK cascades and TRUNCATE.
  yield* sql`CREATE FUNCTION search.invalidate_default_count() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO search.default_count_receipt VALUES (true,false,NULL)
        ON CONFLICT (singleton) DO UPDATE SET valid=false,groups=NULL;
      RETURN NULL;
    END $$`;
  yield* sql`CREATE TRIGGER invalidate_default_count
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON search.vehicle
    FOR EACH STATEMENT EXECUTE FUNCTION search.invalidate_default_count()`;
  yield* sql`CREATE TRIGGER invalidate_default_count
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON search.facet_count
    FOR EACH STATEMENT EXECUTE FUNCTION search.invalidate_default_count()`;

  yield* sql`CREATE FUNCTION search.verify_default_count() RETURNS boolean
    LANGUAGE plpgsql AS $$
    DECLARE verified boolean; totals jsonb;
    BEGIN
      LOCK TABLE search.vehicle, search.facet_count IN SHARE ROW EXCLUSIVE MODE;
      WITH indexed AS (
        SELECT source,service,count(*) AS vehicles FROM search.vehicle GROUP BY source,service
      ), facets AS (
        SELECT source,service,sum(vehicles) AS vehicles FROM search.facet_count GROUP BY source,service
      )
      SELECT (EXISTS (SELECT FROM indexed) OR NOT EXISTS (SELECT FROM inventory.vehicle))
        AND NOT EXISTS (SELECT FROM indexed i FULL JOIN facets f USING (source,service)
          WHERE i.vehicles IS DISTINCT FROM f.vehicles),
        (SELECT jsonb_agg(jsonb_build_object('source',source,'service',service,'vehicles',vehicles)
          ORDER BY source COLLATE "C", service COLLATE "C") FROM facets) INTO verified, totals;
      IF NOT verified THEN totals := NULL; END IF;
      INSERT INTO search.default_count_receipt VALUES (true,totals IS NOT NULL,totals)
        ON CONFLICT (singleton) DO UPDATE SET valid=EXCLUDED.valid,groups=EXCLUDED.groups;
      RETURN verified;
    END $$`;

  // Establish the receipt for installations that already have inventory.
  // A missing or diverging projection keeps its exact vehicle-count fallback.
  yield* sql`SELECT search.verify_default_count()`;
});
