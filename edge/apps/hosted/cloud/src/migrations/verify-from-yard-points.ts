import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// The default count came from search.facet_count, after checking it against search.yard_point.
// Triggers keep the points exact for every writer of search.vehicle, so the points alone give the
// same totals. Saves that still write the facets work with this.
//
// Rolling back, in the orders that were tested:
//   Back to #1376, #1377 or #1378: roll back the code, no undo.
//   Back to #1374: roll back the code, then run undo 77 straight away.
//   Back to before #1374: run undo 76, roll back the code, then run undo 77.
export const verifyFromYardPoints = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE OR REPLACE FUNCTION search.verify_default_count() RETURNS boolean
    LANGUAGE plpgsql AS $$
    DECLARE verified boolean; totals jsonb;
    BEGIN
      LOCK TABLE search.vehicle IN SHARE ROW EXCLUSIVE MODE;
      SELECT jsonb_agg(jsonb_build_object('source',source,'service',service,'vehicles',vehicles)
          ORDER BY source COLLATE "C", service COLLATE "C") INTO totals
        FROM (SELECT source,service,sum(vehicles) AS vehicles FROM search.yard_point
          WHERE vehicles > 0 GROUP BY source,service) points;
      verified := totals IS NOT NULL OR NOT EXISTS (SELECT FROM inventory.vehicle);
      INSERT INTO search.default_count_receipt VALUES (true,totals IS NOT NULL,totals)
        ON CONFLICT (singleton) DO UPDATE SET valid=EXCLUDED.valid,groups=EXCLUDED.groups;
      RETURN verified;
    END $$`;
});
