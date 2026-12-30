import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/** Who was told about a request, so changing it never tells the same puller twice. */
export const createPullerAlerts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE IF NOT EXISTS bounties.puller_alert (
    bounty_id uuid NOT NULL REFERENCES bounties.bounty(id) ON DELETE CASCADE,
    puller_user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    cause text NOT NULL CHECK (cause IN ('posted', 'changed')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (bounty_id, puller_user_id)
  )`;
});
