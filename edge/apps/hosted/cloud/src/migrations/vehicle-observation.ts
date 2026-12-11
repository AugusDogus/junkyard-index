import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createVehicleObservation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.vehicle_observation (
    vin text COLLATE "C" PRIMARY KEY REFERENCES inventory.vehicle(vin) ON DELETE RESTRICT,
    observed_at bigint NOT NULL CHECK(observed_at >= 0))`;
  // Older publishers only check the inventory clocks. A lifecycle write must carry
  // the retained observation forward before those clocks can take over again.
  yield* sql`CREATE FUNCTION inventory.release_vehicle_observation() RETURNS trigger
    LANGUAGE plpgsql AS $$
    DECLARE retained bigint;
    BEGIN
      SELECT observed_at INTO retained FROM inventory.vehicle_observation WHERE vin=NEW.vin;
      IF FOUND THEN
        IF retained > greatest(NEW.last_seen_at, NEW.missing_since_at) THEN
          RAISE EXCEPTION 'Vehicle lifecycle write precedes a retained census observation. Retry with the current publication claim.';
        END IF;
        DELETE FROM inventory.vehicle_observation WHERE vin=NEW.vin;
      END IF;
      RETURN NEW;
    END $$`;
  yield* sql`CREATE TRIGGER release_vehicle_observation
    AFTER UPDATE OF last_seen_at,missing_since_at,missing_run_count ON inventory.vehicle
    FOR EACH ROW EXECUTE FUNCTION inventory.release_vehicle_observation()`;
});
