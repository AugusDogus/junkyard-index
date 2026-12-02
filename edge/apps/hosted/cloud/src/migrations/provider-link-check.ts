import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createProviderLinkCheck = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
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
