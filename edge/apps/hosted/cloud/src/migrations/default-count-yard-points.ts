import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Every source publication verifies the counts, and counting search.vehicle read the
// whole table each time. Triggers keep search.yard_point exact in the same
// transaction, so its few hundred rows give the same totals.
export const verifyDefaultCountFromYardPoints = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE OR REPLACE FUNCTION search.verify_default_count() RETURNS boolean
    LANGUAGE plpgsql AS $$
    DECLARE verified boolean; totals jsonb;
    BEGIN
      LOCK TABLE search.vehicle, search.facet_count IN SHARE ROW EXCLUSIVE MODE;
      WITH indexed AS (
        SELECT source,service,sum(vehicles) AS vehicles FROM search.yard_point
          WHERE vehicles > 0 GROUP BY source,service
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
});
