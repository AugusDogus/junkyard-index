import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertInbox } from "../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { readAlertHealth } from "./alerts.ts";

const now = Date.parse("2026-12-15T15:00:00.000Z");

const setupAlertsSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createInventory;
  yield* createSearch;
  yield* addVehicleSpecFilters;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* createAuth;
  yield* createAlertPreferences;
  yield* createAlertHandoff;
  yield* createAlertInbox;
  yield* sql`INSERT INTO auth."user"(id, name, email) VALUES
    ('user-1', 'User One', 'one@example.invalid'),
    ('user-2', 'User Two', 'two@example.invalid')`;
  yield* sql`INSERT INTO alerts.saved_search(id, user_id, name, query, filters) VALUES
    ('search-1', 'user-1', 'Search One', '', '{}'),
    ('search-2', 'user-2', 'Search Two', '', '{}')`;
  yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen', 'auth', 'digest', 0, 0, 0, 0)`;
});

test("readAlertHealth reports native Cloudflare inbox_check and inbox_intent delivery health", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupAlertsSchema;

      // Legacy check stopped on Dec 13; native inbox_check completed Dec 14.
      yield* sql`INSERT INTO alerts.search_alert_check(id, day, status, checked_through, started_at, last_progress_at, completed_at)
        VALUES ('legacy-13', '2026-12-13', 'complete', '2026-12-13T15:30:00Z', '2026-12-13T15:31:00Z', '2026-12-13T15:31:00Z', '2026-12-13T15:31:00Z')`;
      yield* sql`INSERT INTO alerts.inbox_check(id, day, status, last_progress_at, checked_through, publication_sequence)
        VALUES ('shadow:2026-12-14', '2026-12-14', 'complete', '2026-12-14T18:40:10Z', '2026-12-14T18:39:10Z', 3314)`;
      yield* sql`INSERT INTO alerts.inbox_intent(id, alert_check_id, saved_search_id, user_id, publication_sequence, channel, search_match_version, channel_config_version, payload, created_at)
        VALUES
          ('i-1', 'shadow:2026-12-14', 'search-1', 'user-1', 3314, 'email', 1, 1, '{}', '2026-12-14T18:40:10Z'),
          ('i-2', 'shadow:2026-12-14', 'search-2', 'user-2', 3314, 'email', 1, 1, '{}', '2026-12-14T18:40:10Z')`;
      yield* sql`INSERT INTO alerts.inbox_state(saved_search_id, publication_sequence, channel, user_id, group_id, status, attempts, claimed_at)
        VALUES
          ('search-1', 3314, 'email', 'user-1', 'g-1', 'delivered', 1, '2026-12-14T18:45:00Z'),
          ('search-2', 3314, 'email', 'user-2', 'g-2', 'delivered', 1, '2026-12-14T18:45:00Z')`;

      const healthy = yield* readAlertHealth(now, true);
      expect(healthy.status).toBe("healthy");
      expect(healthy.lastCompletedDay).toBe("2026-12-14");
      expect(healthy.expectedDay).toBe("2026-12-14");
      expect(healthy.recentIntents?.delivered).toBe(2);
      expect(healthy.recentIntents?.created).toBe(2);
      expect(healthy.oldestDeliverableAt).toBeNull();
      expect(healthy.problems).toEqual([]);

      // When disabled, paused still reflects the latest native completed day.
      const paused = yield* readAlertHealth(now, false);
      expect(paused).toEqual({ status: "paused", lastCompletedDay: "2026-12-14" });
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
});

test("readAlertHealth reports searches the last completed check could not match without failing", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupAlertsSchema;
      expect((yield* readAlertHealth(now, true)).deferredSearches).toBeNull();

      yield* sql`INSERT INTO alerts.inbox_check(id, day, status, last_progress_at, checked_through, publication_sequence, deferred_searches)
        VALUES
          ('shadow:2026-12-13', '2026-12-13', 'complete', '2026-12-13T18:40:10Z', '2026-12-13T18:39:10Z', 3313, 9),
          ('shadow:2026-12-14', '2026-12-14', 'complete', '2026-12-14T18:40:10Z', '2026-12-14T18:39:10Z', 3314, 2),
          ('shadow:2026-12-15', '2026-12-15', 'running', '2026-12-15T14:40:10Z', '2026-12-15T14:39:10Z', 3315, 1)`;

      const health = yield* readAlertHealth(now, true);
      expect(health.deferredSearches).toBe(2);
      expect(health.status).toBe("healthy");
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
});

test("readAlertHealth flags overdue native inbox intents and repeated native send failures", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupAlertsSchema;

      yield* sql`INSERT INTO alerts.inbox_check(id, day, status, last_progress_at, checked_through, publication_sequence)
        VALUES ('shadow:2026-12-15', '2026-12-15', 'complete', '2026-12-15T10:00:00Z', '2026-12-15T09:59:00Z', 3315)`;
      yield* sql`INSERT INTO alerts.inbox_intent(id, alert_check_id, saved_search_id, user_id, publication_sequence, channel, search_match_version, channel_config_version, payload, created_at)
        VALUES
          ('i-1', 'shadow:2026-12-15', 'search-1', 'user-1', 3315, 'email', 1, 1, '{}', '2026-12-15T10:00:00Z'),
          ('i-2', 'shadow:2026-12-15', 'search-2', 'user-2', 3315, 'email', 1, 1, '{}', '2026-12-15T10:00:00Z')`;

      // Pending past 2 hours after check completion triggers oldestDeliverableAt problem.
      const overdue = yield* readAlertHealth(now, true);
      expect(overdue.status).toBe("unhealthy");
      expect(overdue.oldestDeliverableAt).not.toBeNull();

      // Repeated retry failures across 2 recipients trigger failingSends problem.
      yield* sql`INSERT INTO alerts.inbox_state(saved_search_id, publication_sequence, channel, user_id, group_id, status, attempts, claimed_at, next_attempt_at)
        VALUES
          ('search-1', 3315, 'email', 'user-1', 'g-1', 'retry', 3, '2026-12-15T14:00:00Z', '2026-12-15T16:00:00Z'),
          ('search-2', 3315, 'email', 'user-2', 'g-2', 'retry', 3, '2026-12-15T14:00:00Z', '2026-12-15T16:00:00Z')`;

      const failing = yield* readAlertHealth(now, true);
      expect(failing.status).toBe("unhealthy");
      expect(failing.failingSends).toEqual([{ channel: "email", intents: 2, recipients: 2 }]);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
});

test("readAlertHealth computes native and check-owned delivery due times without alerts.legacy_ingestion_run", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupAlertsSchema;
      yield* sql`ALTER TABLE alerts.search_notification_intent DROP CONSTRAINT search_notification_intent_run_id_fkey`;
      yield* sql`DROP VIEW alerts.inbox_queue`;
      yield* sql`DROP TABLE alerts.legacy_ingestion_run`;

      yield* sql`INSERT INTO alerts.inbox_check(id, day, status, last_progress_at, checked_through, publication_sequence)
        VALUES ('shadow:2026-12-15', '2026-12-15', 'complete', '2026-12-15T10:00:00Z', '2026-12-15T09:59:00Z', 3315)`;
      yield* sql`INSERT INTO alerts.inbox_intent(id, alert_check_id, saved_search_id, user_id, publication_sequence, channel, search_match_version, channel_config_version, payload, created_at)
        VALUES ('i-native', 'shadow:2026-12-15', 'search-1', 'user-1', 3315, 'email', 1, 1, '{}', '2026-12-15T10:00:00Z')`;

      const nativeOverdue = yield* readAlertHealth(now, true);
      expect(nativeOverdue.status).toBe("unhealthy");
      expect(nativeOverdue.oldestDeliverableAt).toBe("2026-12-15T10:00:00.000Z");

      // Same-day native delivery cooldown clears the native due timestamp.
      yield* sql`INSERT INTO alerts.inbox_delivery(user_id, channel, delivered_at)
        VALUES ('user-1', 'email', '2026-12-15T10:05:00Z')`;
      yield* sql`INSERT INTO alerts.search_notification_intent(id, run_id, publication_sequence, saved_search_id, user_id, channel, search_match_version, channel_config_version, payload, created_at)
        VALUES ('legacy-run-only', 'dropped-run', 3314, 'search-2', 'user-2', 'email', 1, 1, '{}', '2026-12-15T09:00:00Z')`;

      const cooledDown = yield* readAlertHealth(now, true);
      expect(cooledDown.status).toBe("healthy");
      expect(cooledDown.oldestDeliverableAt).toBeNull();

      // Check-owned legacy intents still report overdue delivery cleanly.
      yield* sql`INSERT INTO alerts.search_alert_check(id, day, status, checked_through, started_at, last_progress_at, completed_at)
        VALUES ('legacy-check', '2026-12-15', 'complete', '2026-12-15T10:59:00Z', '2026-12-15T10:55:00Z', '2026-12-15T11:00:00Z', '2026-12-15T11:00:00Z')`;
      yield* sql`INSERT INTO alerts.search_notification_intent(id, alert_check_id, publication_sequence, saved_search_id, user_id, channel, search_match_version, channel_config_version, payload, created_at)
        VALUES ('legacy-check-owned', 'legacy-check', 3315, 'search-2', 'user-2', 'email', 1, 1, '{}', '2026-12-15T11:00:00Z')`;

      const legacyOverdue = yield* readAlertHealth(now, true);
      expect(legacyOverdue.status).toBe("unhealthy");
      expect(legacyOverdue.oldestDeliverableAt).toBe("2026-12-15T11:00:00.000Z");
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
});
