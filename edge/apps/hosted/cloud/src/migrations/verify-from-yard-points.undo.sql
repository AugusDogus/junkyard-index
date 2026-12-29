-- Schema undo for migration 77_verify_from_yard_points (undo 77).
-- Restores the check of search.facet_count against search.yard_point from
-- migration 67, and counts the facets again.
--
-- Rolling back, in the orders that were tested:
--   Back to #1376, #1377 or #1378: roll back the code, no undo.
--   Back to #1374: roll back the code, then run undo 77 straight away.
--   Back to before #1374: run undo 76, roll back the code, then run undo 77.
--
-- Do not run this while #1379 is live: its saves do not write the facets, so the
-- restored check refuses them. Without this undo, code from before #1376 gives no
-- error: its saves succeed, but its filters and totals are out of date for every
-- yard no save has touched since.
--
-- It blocks writes to search.vehicle, but not reads, while it counts every car.
-- Run it between crawls. It is safe to run twice.
--
-- To apply migration 77 again: the migrator runs only ids above the highest one
-- in effect_sql_migrations. If 77 is the highest, delete its row and run it. If a
-- later migration is recorded, do not delete rows. Ship this change again under a
-- new number.

BEGIN;

LOCK TABLE search.vehicle, search.facet_count IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION search.verify_default_count() RETURNS boolean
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
END $$;

DELETE FROM search.facet_count;
INSERT INTO search.facet_count (source, location_code, service, make, make_aliases, year, color, vehicles)
  SELECT source, location_code, service, make, make_aliases, year, color, count(*)
  FROM search.vehicle GROUP BY 1, 2, 3, 4, 5, 6, 7;

SELECT search.verify_default_count();

COMMIT;
