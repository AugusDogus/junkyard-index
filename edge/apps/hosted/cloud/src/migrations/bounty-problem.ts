import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/**
 * Problems with a paid bounty, told to us by the buyer or puller or by Stripe as a dispute. A person
 * settles each one and then sets `resolved_at`.
 */
export const createBountyProblems = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE IF NOT EXISTS bounties.problem (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bounty_id uuid NOT NULL REFERENCES bounties.bounty(id) ON DELETE CASCADE,
    source text NOT NULL CHECK (source IN ('buyer', 'puller', 'dispute')),
    reporter_user_id text REFERENCES auth."user"(id) ON DELETE SET NULL,
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 40),
    details text CHECK (details IS NULL OR length(details) <= 1000),
    stripe_dispute_id text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    notified_at timestamptz,
    resolved_at timestamptz
  )`;

  yield* sql`CREATE INDEX IF NOT EXISTS problem_open ON bounties.problem (bounty_id) WHERE resolved_at IS NULL`;

  yield* sql`CREATE TABLE IF NOT EXISTS bounties.stall_alert (
    bounty_id uuid NOT NULL REFERENCES bounties.bounty(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('paid', 'pulled', 'shipped')),
    sent_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (bounty_id, kind)
  )`;
});
