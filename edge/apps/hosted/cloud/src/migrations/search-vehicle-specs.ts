import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Expand-only spec columns and indexes for VIN-decoded drivetrain, transmission,
// engine categories, and trim search filters.
export const addVehicleSpecFilters = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE inventory.vehicle ADD COLUMN IF NOT EXISTS drive_type text`;

  yield* sql`ALTER TABLE search.vehicle ADD COLUMN IF NOT EXISTS drivetrain text`;
  yield* sql`ALTER TABLE search.vehicle ADD COLUMN IF NOT EXISTS transmission_kind text`;
  yield* sql`ALTER TABLE search.vehicle ADD COLUMN IF NOT EXISTS engine_specs text[] NOT NULL DEFAULT '{}'`;
  yield* sql`ALTER TABLE search.vehicle ADD COLUMN IF NOT EXISTS trim_lower text`;

  yield* sql`CREATE INDEX IF NOT EXISTS search_drivetrain ON search.vehicle (
    drivetrain, known DESC, arrival_ts DESC, vin
  ) WHERE drivetrain IS NOT NULL`;

  yield* sql`CREATE INDEX IF NOT EXISTS search_transmission_kind ON search.vehicle (
    transmission_kind, known DESC, arrival_ts DESC, vin
  ) WHERE transmission_kind IS NOT NULL`;

  yield* sql`CREATE INDEX IF NOT EXISTS search_engine_specs ON search.vehicle USING gin (engine_specs)`;

  yield* sql`CREATE INDEX IF NOT EXISTS search_trim_lower ON search.vehicle (
    trim_lower, known DESC, arrival_ts DESC, vin
  ) WHERE trim_lower IS NOT NULL`;
});
