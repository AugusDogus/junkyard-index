import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// External customer IDs, credentials and session tokens are already established in Turso.
// The copy preserves their exact text and converts epoch milliseconds to timestamptz(3).
export const createAuth = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA auth`;
  yield* sql`CREATE TABLE auth."user" (
    id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
    email_verified boolean NOT NULL DEFAULT false, image text, discord_id text,
    discord_app_installed boolean NOT NULL DEFAULT false, location_preference_mode text,
    location_zip_code text, location_lat double precision, location_lng double precision,
    terms_accepted_at timestamptz(3), terms_version text,
    created_at timestamptz(3) NOT NULL DEFAULT now(), updated_at timestamptz(3) NOT NULL DEFAULT now()
  )`;
  yield* sql`CREATE TABLE auth.session (
    id text PRIMARY KEY, expires_at timestamptz(3) NOT NULL, token text NOT NULL UNIQUE,
    created_at timestamptz(3) NOT NULL DEFAULT now(), updated_at timestamptz(3) NOT NULL,
    ip_address text, user_agent text, user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE
  )`;
  yield* sql`CREATE INDEX session_user_idx ON auth.session(user_id)`;
  yield* sql`CREATE TABLE auth.account (
    id text PRIMARY KEY, account_id text NOT NULL, provider_id text NOT NULL,
    user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    access_token text, refresh_token text, id_token text, access_token_expires_at timestamptz(3),
    refresh_token_expires_at timestamptz(3), scope text, password text,
    created_at timestamptz(3) NOT NULL DEFAULT now(), updated_at timestamptz(3) NOT NULL
  )`;
  yield* sql`CREATE INDEX account_user_idx ON auth.account(user_id)`;
  yield* sql`CREATE TABLE auth.verification (
    id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL,
    expires_at timestamptz(3) NOT NULL, created_at timestamptz(3) NOT NULL DEFAULT now(),
    updated_at timestamptz(3) NOT NULL DEFAULT now()
  )`;
  yield* sql`CREATE INDEX verification_identifier_idx ON auth.verification(identifier)`;
});
