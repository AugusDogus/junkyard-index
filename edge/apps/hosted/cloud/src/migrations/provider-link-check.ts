import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createProviderLinkCheck = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const missing = yield* sql<{ id: number }>`SELECT id FROM generate_series(1,36) id
    WHERE NOT EXISTS (SELECT 1 FROM effect_sql_migrations WHERE migration_id=id) ORDER BY id`;

  if (missing.length)
    return yield* Effect.fail(
      new Error(
        "Before provider_link_check, apply missing migrations " +
          missing.map((row) => row.id).join(", "),
      ),
    );

  yield* sql`CREATE TABLE inventory.provider_link_check (
    source text PRIMARY KEY,
    outcome text NOT NULL CHECK (outcome IN ('pass','partial','degraded','fail','inconclusive','skipped')),
    streak integer NOT NULL CHECK (streak > 0),
    since timestamptz NOT NULL,
    checked_at timestamptz NOT NULL CHECK (checked_at >= since),
    detail jsonb NOT NULL
  )`;
  yield* sql`CREATE INDEX vehicle_provider_link_pick ON inventory.vehicle
    (source, location_code, make COLLATE "C", model COLLATE "C", vin) WHERE missing_since_at IS NULL`;
});
