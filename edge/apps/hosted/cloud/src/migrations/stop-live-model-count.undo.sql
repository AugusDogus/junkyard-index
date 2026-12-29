-- Schema undo for migration 76_stop_live_model_count (undo 76).
-- Restores the triggers that keep inventory.live_model_count, and counts it again.
--
-- Rolling back, in the orders that were tested:
--   Back to #1376, #1377 or #1378: roll back the code, no undo.
--   Back to #1374: roll back the code, then run undo 77 straight away.
--   Back to before #1374: run undo 76, roll back the code, then run undo 77.
--
-- Saves from before #1374 read this table. Without this undo they do not always
-- refuse: some commit a wrong yard count.
--
-- It blocks writes to inventory.vehicle, but not reads, while it counts every
-- live car. Run it between crawls. It is safe to run twice.
--
-- To apply migration 76 again: the migrator runs only ids above the highest one
-- in effect_sql_migrations. If 77 is the highest, delete rows 76 and 77 and run
-- it; both are safe to repeat. If a later migration is recorded, do not delete
-- rows. Ship these changes again under a new number.

BEGIN;

LOCK TABLE inventory.vehicle IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE TRIGGER live_models_inserted AFTER INSERT ON inventory.vehicle
  REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION inventory.count_live_models();
CREATE OR REPLACE TRIGGER live_models_updated AFTER UPDATE ON inventory.vehicle
  REFERENCING OLD TABLE AS removed NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION inventory.count_live_models();
CREATE OR REPLACE TRIGGER live_models_deleted AFTER DELETE ON inventory.vehicle
  REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION inventory.count_live_models();
CREATE OR REPLACE TRIGGER live_models_truncated AFTER TRUNCATE ON inventory.vehicle
  FOR EACH STATEMENT EXECUTE FUNCTION inventory.count_live_models();

DELETE FROM inventory.live_model_count;
INSERT INTO inventory.live_model_count (source, location_code, make, model, vehicles)
  SELECT source, location_code, make, model, count(*)::int FROM inventory.vehicle
  WHERE missing_since_at IS NULL GROUP BY 1, 2, 3, 4;

COMMIT;
