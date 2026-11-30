import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createAlertPreferences = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA alerts`;
  yield* sql`CREATE TABLE alerts.saved_search (
    id text PRIMARY KEY, user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    name text NOT NULL, query text NOT NULL, filters text NOT NULL,
    email_alerts_enabled boolean NOT NULL DEFAULT false, discord_alerts_enabled boolean NOT NULL DEFAULT false,
    search_match_version integer NOT NULL DEFAULT 1 CHECK (search_match_version > 0),
    email_config_version integer NOT NULL DEFAULT 1 CHECK (email_config_version > 0),
    discord_config_version integer NOT NULL DEFAULT 1 CHECK (discord_config_version > 0),
    email_start_sequence bigint NOT NULL DEFAULT 0, discord_start_sequence bigint NOT NULL DEFAULT 0,
    last_matched_publication_sequence bigint NOT NULL DEFAULT 0, last_checked_at timestamptz(3),
    alert_quarantined_at timestamptz(3), alert_quarantine_reason text, processing_lock timestamptz(3),
    created_at timestamptz(3) NOT NULL DEFAULT now(), updated_at timestamptz(3) NOT NULL DEFAULT now(),
    UNIQUE (user_id,id))`;
  // Earlier intents retain their original Vercel ingestion run. New daily checks
  // own their own rows. Keep the full legacy run on import for the copy audit.
  yield* sql`CREATE TABLE alerts.legacy_ingestion_run (
    id text PRIMARY KEY, source_record jsonb NOT NULL CHECK (
      jsonb_typeof(source_record) = 'object' AND source_record ? 'id' AND source_record -> 'id' = to_jsonb(id)))`;
  yield* sql`CREATE TABLE alerts.search_alert_check (
    id text PRIMARY KEY, day text NOT NULL UNIQUE, status text NOT NULL CHECK (status IN ('running','complete','superseded')),
    checked_through timestamptz(3) NOT NULL, search_cursor text, started_at timestamptz(3) NOT NULL,
    last_progress_at timestamptz(3) NOT NULL, completed_at timestamptz(3))`;
  yield* sql`CREATE TABLE alerts.search_notification_intent (
    id text PRIMARY KEY, run_id text REFERENCES alerts.legacy_ingestion_run(id) ON DELETE CASCADE,
    alert_check_id text REFERENCES alerts.search_alert_check(id) ON DELETE CASCADE,
    publication_sequence bigint NOT NULL, saved_search_id text NOT NULL, user_id text NOT NULL,
    channel text NOT NULL CHECK (channel IN ('email','discord')), search_match_version integer NOT NULL,
    channel_config_version integer NOT NULL, payload text NOT NULL, status text NOT NULL DEFAULT 'pending',
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0), delivery_group_id text, claim_token text,
    claimed_at timestamptz(3), next_attempt_at timestamptz(3), last_error text,
    created_at timestamptz(3) NOT NULL DEFAULT now(), delivered_at timestamptz(3), cancelled_at timestamptz(3),
    FOREIGN KEY (user_id,saved_search_id) REFERENCES alerts.saved_search(user_id,id) ON DELETE CASCADE,
    CHECK ((run_id IS NULL) <> (alert_check_id IS NULL)), UNIQUE (saved_search_id,publication_sequence,channel))`;
  yield* sql`CREATE INDEX open_alert_channel ON alerts.search_notification_intent
    (saved_search_id,channel) WHERE delivered_at IS NULL AND cancelled_at IS NULL`;
});
