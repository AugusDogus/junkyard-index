import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const addPullerEmailAlerts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bounties.puller_profile
    ADD COLUMN IF NOT EXISTS email_alerts_enabled boolean NOT NULL DEFAULT true`;
});
