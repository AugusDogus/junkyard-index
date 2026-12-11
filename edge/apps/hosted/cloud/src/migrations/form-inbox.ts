import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// This schema receives stage submissions only. Customer imports and delivery
// jobs must never read this inbox, including during DNS cutover or rollback.
export const createFormInbox = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA form_test_inbox`;
  yield* sql`CREATE TABLE form_test_inbox.contact (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    received_at timestamptz NOT NULL DEFAULT now(),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
    email text NOT NULL,
    message text NOT NULL CHECK (length(message) BETWEEN 5 AND 5000)
  )`;
  yield* sql`CREATE TABLE form_test_inbox.yard_request (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    received_at timestamptz NOT NULL DEFAULT now(),
    user_id text REFERENCES auth."user"(id) ON DELETE SET NULL,
    yard_name text NOT NULL CHECK (length(yard_name) BETWEEN 1 AND 200),
    website text, requester_email text CHECK (length(requester_email) <= 320),
    client_distinct_id text CHECK (length(client_distinct_id) <= 255),
    rate_key text NOT NULL
  )`;
  yield* sql`CREATE INDEX yard_rate_window ON form_test_inbox.yard_request (rate_key,received_at)`;
});
