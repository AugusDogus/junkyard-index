import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Expand-only. Remembers which alerts a failed payment switched off, so a later
// payment can switch the same ones back on. Constant defaults avoid a table rewrite.
export const addSavedSearchAlertPause = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET LOCAL lock_timeout = '500ms'`;
      yield* sql`ALTER TABLE alerts.saved_search
        ADD COLUMN IF NOT EXISTS email_alerts_paused_for_billing boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS discord_alerts_paused_for_billing boolean NOT NULL DEFAULT false`;
    }),
  );
});
