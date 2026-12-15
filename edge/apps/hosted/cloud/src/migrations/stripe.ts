import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createStripeBilling = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE billing.stripe_customer (
    user_id text PRIMARY KEY REFERENCES auth."user"(id) ON DELETE RESTRICT,
    customer_id text NOT NULL UNIQUE,
    live boolean NOT NULL,
    overview text NOT NULL DEFAULT 'none' CHECK (overview IN ('none','active-lite','active-full','needs_attention')),
    subscription jsonb,
    paid_until timestamptz,
    digest text CHECK (digest ~ '^[0-9a-f]{64}$'),
    synced_at timestamptz,
    checkout_key uuid,
    checkout_price text,
    checkout_expires_at timestamptz,
    CHECK ((overview='none') = (subscription IS NULL)),
    CHECK ((overview IN ('active-lite','active-full')) = (paid_until IS NOT NULL)),
    CHECK ((digest IS NULL) = (synced_at IS NULL)),
    CHECK (num_nonnulls(checkout_key,checkout_price,checkout_expires_at) IN (0,3))
  )`;
});
