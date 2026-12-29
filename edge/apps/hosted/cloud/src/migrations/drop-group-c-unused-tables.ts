import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Drop the owner-approved Group C unused non-Polar tables, the chesterfield_close
// view, and the retired crawl_budget schema. Keep all billing.polar_* tables,
// transfer lock singletons, Group D objects, and every active inventory/search table.
export const dropGroupCUnusedTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Replace alerts.inbox_queue first so it no longer references alerts.legacy_ingestion_run
  // while preserving the exact view columns and alerts.claim_inbox_group behavior.
  yield* sql`CREATE OR REPLACE VIEW alerts.inbox_queue AS
    WITH inputs AS (
      SELECT 'legacy' AS origin,'legacy:' || i.id AS id,i.user_id,i.channel,i.saved_search_id,
        i.publication_sequence,i.search_match_version,i.channel_config_version,i.payload,i.created_at,
        i.status,i.attempts,i.delivery_group_id,i.claimed_at,i.next_attempt_at,
        coalesce(c.status <> 'running', false) AS finished
      FROM alerts.search_notification_intent i
      LEFT JOIN alerts.search_alert_check c ON c.id=i.alert_check_id
      WHERE i.status IN ('pending','sending','retry') AND i.delivered_at IS NULL AND i.cancelled_at IS NULL
      UNION ALL
      SELECT 'window','window:' || i.id,i.user_id,i.channel,i.saved_search_id,
        i.publication_sequence,i.search_match_version,i.channel_config_version,i.payload,i.created_at,
        'pending',0,NULL,NULL,NULL,c.status <> 'running'
      FROM alerts.inbox_intent i JOIN alerts.inbox_check c ON c.id=i.alert_check_id
      WHERE NOT EXISTS(SELECT 1 FROM alerts.search_notification_intent l
        WHERE (l.saved_search_id,l.publication_sequence,l.channel)=(i.saved_search_id,i.publication_sequence,i.channel))
    )
    SELECT i.origin,i.id,i.user_id,i.channel,i.saved_search_id,i.publication_sequence,i.payload,i.created_at,i.finished,
      coalesce(s.status,i.status) AS status,coalesce(s.attempts,i.attempts) AS attempts,
      coalesce(s.group_id,i.delivery_group_id) AS group_id,coalesce(s.claimed_at,i.claimed_at) AS claimed_at,
      CASE WHEN s.status IS NULL THEN i.next_attempt_at ELSE s.next_attempt_at END AS next_attempt_at,
      CASE WHEN pref.id IS NULL THEN 'saved_search_deleted'
        WHEN i.user_id <> pref.user_id THEN 'saved_search_owner_changed'
        WHEN i.search_match_version <> pref.search_match_version THEN 'search_match_version_changed'
        WHEN i.channel='email' AND NOT (pref.email_alerts_enabled AND pref.email_config_version=i.channel_config_version
          AND i.publication_sequence>pref.email_start_sequence) THEN 'channel_no_longer_eligible'
        WHEN i.channel='discord' AND NOT (pref.discord_alerts_enabled AND pref.discord_config_version=i.channel_config_version
          AND i.publication_sequence>pref.discord_start_sequence AND u.discord_app_installed AND u.discord_id IS NOT NULL)
          THEN 'channel_no_longer_eligible' END AS cancellation
    FROM inputs i LEFT JOIN alerts.inbox_state s USING(saved_search_id,publication_sequence,channel)
    LEFT JOIN alerts.saved_search pref ON pref.id=i.saved_search_id
    LEFT JOIN auth."user" u ON u.id=pref.user_id`;

  // Drop the incoming FK on alerts.search_notification_intent before dropping
  // alerts.legacy_ingestion_run (never use CASCADE on alerts.legacy_ingestion_run).
  yield* sql`ALTER TABLE alerts.search_notification_intent
    DROP CONSTRAINT IF EXISTS search_notification_intent_run_id_fkey`;

  yield* sql`DROP TABLE IF EXISTS alerts.legacy_ingestion_run`;
  yield* sql`DROP TABLE IF EXISTS alerts.legacy_change_outbox`;
  yield* sql`DROP TABLE IF EXISTS alerts.legacy_projector_checkpoint`;
  yield* sql`DROP TABLE IF EXISTS inventory.model_document`;
  yield* sql`DROP TABLE IF EXISTS inventory.provider_link_check`;

  // Drop the view depending on crawl_budget.native_observation and its empty schema.
  yield* sql`DROP VIEW IF EXISTS chesterfield_close.native_observation`;
  yield* sql`DROP SCHEMA IF EXISTS chesterfield_close`;

  // Drop all 21 crawl_budget tables together without CASCADE: Postgres resolves
  // their internal circular foreign keys while still rejecting any external dependency.
  yield* sql`DROP TABLE IF EXISTS
    crawl_budget.attempt_yard,
    crawl_budget.bristol_slot,
    crawl_budget.bristol_day,
    crawl_budget.discovery_route,
    crawl_budget.inventory_route,
    crawl_budget.native_document,
    crawl_budget.native_observation,
    crawl_budget.native_route,
    crawl_budget.native_host,
    crawl_budget.partsgalore_day,
    crawl_budget.pullapart_slot,
    crawl_budget.pullapart_day,
    crawl_budget.pyp_attempt,
    crawl_budget.pyp_day_scope,
    crawl_budget.pyp_day,
    crawl_budget.tulsa_slot,
    crawl_budget.tulsa_day,
    crawl_budget.native_attempt,
    crawl_budget.upstream,
    crawl_budget.attempt,
    crawl_budget.scope`;

  yield* sql`DROP FUNCTION IF EXISTS crawl_budget.fence_bristol_slot()`;
  yield* sql`DROP FUNCTION IF EXISTS crawl_budget.fence_bristol_mode()`;
  yield* sql`DROP FUNCTION IF EXISTS crawl_budget.fence_tulsa_day()`;
  yield* sql`DROP FUNCTION IF EXISTS crawl_budget.fence_tulsa_slot()`;
  yield* sql`DROP SCHEMA IF EXISTS crawl_budget`;
});
