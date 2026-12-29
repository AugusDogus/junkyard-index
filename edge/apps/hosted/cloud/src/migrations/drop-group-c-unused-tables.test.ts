import { PgliteClient } from "@effect/sql-pglite";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { captureInboxGroup } from "../alert-inbox/capture.ts";
import { readAlertHealth } from "../status/alerts.ts";
import { createAlertHandoff } from "./alert-handoff.ts";
import { createAlertInbox } from "./alert-inbox.ts";
import { createAlertPreferences } from "./alert-preferences.ts";
import { createAuth } from "./auth.ts";
import { createBillingHandoff } from "./billing-handoff.ts";
import { createBristolPairing } from "./bristol-pairing.ts";
import { createCarCatalog } from "./car-catalog.ts";
import { createCrawlBudget } from "./crawl-budget.ts";
import { createCrawlerPublication } from "./crawler-publication.ts";
import { createDefaultCountReceipt } from "./default-count-receipt.ts";
import { addLegacyInventoryPaths, createDirectorySitemaps } from "./directory-sitemap.ts";
import { dropGroupCUnusedTables } from "./drop-group-c-unused-tables.ts";
import { createGroupedCrawlBudget } from "./grouped-crawl-budget.ts";
import { createInventory } from "./inventory.ts";
import { createReconciliations } from "./inventory-reconciliation.ts";
import { createLiveModelCount } from "./live-model-count.ts";
import { addModelCatalog } from "./model-catalog.ts";
import { createModelDocuments } from "./model-documents.ts";
import { createNativeDocument } from "./native-document.ts";
import { createNativeYardDirectory } from "./native-yard-directory.ts";
import { createPartsGaloreDay } from "./partsgalore-day.ts";
import { createPolarAdmission } from "./polar-admission.ts";
import { createPolarWriter } from "./polar-writer.ts";
import { createProviderLinkCheck } from "./provider-link-check.ts";
import { addPublicationClock } from "./publication-clock.ts";
import { createPullapartJointDemand } from "./pullapart-joint-demand.ts";
import { createPypCrawlLedger } from "./pyp-crawl-ledger.ts";
import { createSourceCensus } from "./source-census.ts";
import { createSearchVisibility } from "./search-visibility.ts";
import { addVehicleSpecFilters } from "./search-vehicle-specs.ts";
import { createSearch } from "./search.ts";
import { createStripeBilling } from "./stripe.ts";
import { createTulsaPairing } from "./tulsa-pairing.ts";
import { createYardPageContexts } from "./yard-page-context.ts";

const droppedObjects = [
  "alerts.legacy_ingestion_run",
  "alerts.legacy_change_outbox",
  "alerts.legacy_projector_checkpoint",
  "inventory.model_document",
  "inventory.provider_link_check",
  "chesterfield_close.native_observation",
  "crawl_budget.attempt",
  "crawl_budget.attempt_yard",
  "crawl_budget.bristol_day",
  "crawl_budget.bristol_slot",
  "crawl_budget.discovery_route",
  "crawl_budget.inventory_route",
  "crawl_budget.native_attempt",
  "crawl_budget.native_document",
  "crawl_budget.native_host",
  "crawl_budget.native_observation",
  "crawl_budget.native_route",
  "crawl_budget.partsgalore_day",
  "crawl_budget.pullapart_day",
  "crawl_budget.pullapart_slot",
  "crawl_budget.pyp_attempt",
  "crawl_budget.pyp_day",
  "crawl_budget.pyp_day_scope",
  "crawl_budget.scope",
  "crawl_budget.tulsa_day",
  "crawl_budget.tulsa_slot",
  "crawl_budget.upstream",
] as const;

const preservedPolarTables = [
  "billing.polar_legacy_grant",
  "billing.polar_rollback_release",
  "billing.polar_unbound_customer",
  "billing.polar_customer",
  "billing.polar_subscription",
  "billing.polar_delivery",
  "billing.polar_effect",
  "billing.polar_admission_base",
  "billing.polar_generation",
  "billing.polar_product",
  "billing.polar_writer",
  "billing.checkout_origin",
  "billing.operation_generation",
  "billing.stripe_customer",
] as const;

const preservedKeepTables = [
  "inventory.yard_page_context",
  "inventory.yard_page_publication",
  "inventory.directory_sitemap",
  "inventory.car_sitemap",
  "inventory.model_publication",
  "search.yard_point",
  "search.default_count_receipt",
  "alerts.transfer_generation",
] as const;

const preservedGroupDObjects = [
  "search.facet_count",
  "inventory.live_model_count",
  "inventory.current_yard_context",
  "inventory.current_yard_taxonomy",
  "inventory.current_directory_sitemap",
  "inventory.native_yard_directory",
] as const;

const setupBeforeMigration78 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createInventory;
  yield* createSearch;
  yield* addVehicleSpecFilters;
  yield* createYardPoints;
  yield* createCarCatalog;
  yield* createCrawlBudget;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createSearchVisibility;
  yield* addModelCatalog;
  yield* createModelDocuments;
  yield* createBristolPairing;
  yield* createAuth;
  yield* createAlertPreferences;
  yield* createTulsaPairing;
  yield* createDefaultCountReceipt;
  yield* createAlertHandoff;
  yield* createBillingHandoff;
  yield* createPolarAdmission;
  yield* createPolarWriter;
  yield* createAlertInbox;
  yield* createSourceCensus;
  yield* createGroupedCrawlBudget;
  yield* createNativeDocument;
  yield* createPullapartJointDemand;

  // createProviderLinkCheck requires migrations 1..36 to be recorded.
  yield* sql`CREATE TABLE effect_sql_migrations (
    migration_id integer PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    name text NOT NULL
  )`;
  yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
    SELECT id, 'fixture_' || id FROM generate_series(1, 36) AS id`;
  yield* createProviderLinkCheck;
  yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (37, 'provider_link_check')`;

  yield* createNativeYardDirectory;
  yield* createPypCrawlLedger;
  yield* createPartsGaloreDay;
  yield* createStripeBilling;
  yield* createLiveModelCount;

  // Reproduce production's chesterfield_close view on crawl_budget.native_observation.
  yield* sql`CREATE SCHEMA chesterfield_close`;
  yield* sql`CREATE VIEW chesterfield_close.native_observation AS
    SELECT attempt_id, identity, witness FROM crawl_budget.native_observation WHERE false`;
});

test("migration 78 drops only approved Group C objects, preserves Polar/Keep/Group D objects, and keeps alert inbox and health working", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupBeforeMigration78;

      // Confirm all 27 Group C objects and 4 crawl_budget functions exist beforehand.
      for (const objectName of droppedObjects) {
        const [row] = yield* sql<{
          reg: string | null;
        }>`SELECT to_regclass(${objectName})::text AS reg`;

        expect(row?.reg).not.toBeNull();
      }

      const [beforeFns] = yield* sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'crawl_budget'`;

      expect(beforeFns?.n).toBe(4);

      const [beforeFk] = yield* sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_constraint
        WHERE conname = 'search_notification_intent_run_id_fkey'`;

      expect(beforeFk?.n).toBe(1);

      // Apply migration 78 twice to prove idempotency.
      yield* dropGroupCUnusedTables;
      yield* dropGroupCUnusedTables;

      // All 26 Group C tables and chesterfield_close.native_observation are gone.
      for (const objectName of droppedObjects) {
        const [row] = yield* sql<{
          reg: string | null;
        }>`SELECT to_regclass(${objectName})::text AS reg`;

        expect(row?.reg).toBeNull();
      }

      const schemas = yield* sql<{ nspname: string }>`
        SELECT nspname FROM pg_namespace
        WHERE nspname IN ('crawl_budget', 'chesterfield_close')`;

      expect(schemas).toEqual([]);

      const [afterFk] = yield* sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_constraint
        WHERE conname = 'search_notification_intent_run_id_fkey'`;

      expect(afterFk?.n).toBe(0);

      // Every Polar table, Keep table, and Group D object stays intact.
      for (const objectName of [
        ...preservedPolarTables,
        ...preservedKeepTables,
        ...preservedGroupDObjects,
      ]) {
        const [row] = yield* sql<{
          reg: string | null;
        }>`SELECT to_regclass(${objectName})::text AS reg`;

        expect(row?.reg).not.toBeNull();
      }

      const [liveModelFn] = yield* sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'inventory' AND p.proname = 'count_live_models'`;

      expect(liveModelFn?.n).toBe(1);

      // alerts.inbox_queue no longer references alerts.legacy_ingestion_run.
      const [viewDef] = yield* sql<{ def: string }>`
        SELECT pg_get_viewdef('alerts.inbox_queue'::regclass, true) AS def`;

      expect(viewDef?.def).not.toContain("legacy_ingestion_run");

      // Verify alerts.inbox_queue, alerts.claim_inbox_group, captureInboxGroup, and readAlertHealth.
      const now = Date.parse("2026-12-15T15:00:00.000Z");
      yield* sql`CREATE SCHEMA auth_transfer`;
      yield* sql`CREATE TABLE auth_transfer.baseline (singleton boolean PRIMARY KEY, generation text NOT NULL)`;
      yield* sql`INSERT INTO auth_transfer.baseline VALUES (true, 'auth')`;
      yield* sql`INSERT INTO auth."user"(id, name, email) VALUES ('u-1', 'Fixture', 'u1@example.invalid')`;
      yield* sql`INSERT INTO alerts.saved_search(id, user_id, name, query, filters, email_alerts_enabled)
        VALUES ('s-1', 'u-1', 'Civic', 'civic', '{}', true)`;
      yield* sql`INSERT INTO alerts.transfer_generation VALUES (true, 'alerts', 'auth', 'digest', 1, 1, 0, 0)`;
      yield* sql`INSERT INTO billing.polar_generation VALUES (true, 'production', 'org', repeat('f', 64), '2026-12-14', '2026-12-15T10:00Z')`;
      yield* sql`INSERT INTO billing.operation_generation VALUES (true, 'billing', 'auth', repeat('a', 64))`;
      yield* sql`INSERT INTO billing.polar_admission_base VALUES (true, 'legacy', 'production', 'org', repeat('f', 64), repeat('a', 64), 'auth', 'billing', repeat('b', 64))`;
      yield* sql`INSERT INTO billing.polar_customer(user_id, customer_id, tier) VALUES ('u-1', 'cust-1', 'full')`;
      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${now}, '[]', '[{"source":"pyp","publishedAt":null}]')`;

      const payload = JSON.stringify({
        searchId: "s-1",
        searchName: "Civic",
        query: "civic",
        searchUrl: "https://test-inbox.invalid/search",
        match: { count: 1, previewVehicles: [] },
      });

      // Historical run_id-only intent (alert_check_id IS NULL) is ignored cleanly.
      yield* sql`INSERT INTO alerts.search_notification_intent
        (id, run_id, publication_sequence, saved_search_id, user_id, channel, search_match_version, channel_config_version, payload, created_at)
        VALUES ('legacy-run-only', 'dropped-run-1', 10, 's-1', 'u-1', 'email', 1, 1, ${payload}, '2026-12-15T09:00:00Z')`;

      // Check-owned legacy intents distinguish complete vs running checks.
      yield* sql`INSERT INTO alerts.search_alert_check(id, day, status, checked_through, started_at, last_progress_at, completed_at)
        VALUES
          ('check-complete', '2026-12-14', 'complete', '2026-12-14T10:00:00Z', '2026-12-14T09:55:00Z', '2026-12-14T10:00:00Z', '2026-12-14T10:00:00Z'),
          ('check-running', '2026-12-13', 'running', '2026-12-13T10:00:00Z', '2026-12-13T09:55:00Z', '2026-12-13T10:00:00Z', NULL)`;
      yield* sql`INSERT INTO alerts.search_notification_intent
        (id, alert_check_id, publication_sequence, saved_search_id, user_id, channel, search_match_version, channel_config_version, payload, created_at)
        VALUES
          ('legacy-complete', 'check-complete', 12, 's-1', 'u-1', 'email', 1, 1, ${payload}, '2026-12-15T10:05:00Z'),
          ('legacy-running', 'check-running', 13, 's-1', 'u-1', 'email', 1, 1, ${payload}, '2026-12-15T10:10:00Z')`;

      // Native window intent is queued, reported by readAlertHealth, claimed, and captured.
      yield* sql`INSERT INTO alerts.inbox_check(id, day, status, last_progress_at, checked_through, publication_sequence)
        VALUES ('shadow:2026-12-15', '2026-12-15', 'complete', '2026-12-15T10:00:00Z', '2026-12-15T09:59:00Z', 11)`;
      yield* sql`INSERT INTO alerts.inbox_intent
        (id, alert_check_id, saved_search_id, user_id, publication_sequence, channel, search_match_version, channel_config_version, payload, created_at)
        VALUES ('i-1', 'shadow:2026-12-15', 's-1', 'u-1', 11, 'email', 1, 1, ${payload}, '2026-12-15T10:00:00Z')`;

      const queueRows = yield* sql<{ id: string; finished: boolean }>`
        SELECT id, finished FROM alerts.inbox_queue ORDER BY id`;

      expect(queueRows).toEqual([
        { id: "legacy:legacy-complete", finished: true },
        { id: "legacy:legacy-run-only", finished: false },
        { id: "legacy:legacy-running", finished: false },
        { id: "window:i-1", finished: true },
      ]);

      const overdue = yield* readAlertHealth(now, true);
      expect(overdue.status).toBe("unhealthy");
      expect(overdue.oldestDeliverableAt).toBe("2026-12-15T10:00:00.000Z");

      // Both the completed check-owned legacy intent and the native window intent are
      // claimed together in one email digest; the run_id-only and running-check intents are excluded.
      const delivered = yield* captureInboxGroup("email", now);
      expect(delivered).toEqual({ claimed: 2, captured: 1, cancelled: 0, retried: 0 });
      expect(
        yield* sql<{ publication_sequence: string; status: string }>`
          SELECT publication_sequence::text, status FROM alerts.inbox_state
          ORDER BY publication_sequence`,
      ).toEqual([
        { publication_sequence: "11", status: "delivered" },
        { publication_sequence: "12", status: "delivered" },
      ]);

      // Mark the legacy intent delivered as well so readAlertHealth sees zero overdue work.
      yield* sql`UPDATE alerts.search_notification_intent
        SET status = 'delivered', delivered_at = '2026-12-15T15:00:00Z'
        WHERE id = 'legacy-complete'`;

      const healthy = yield* readAlertHealth(now, true);
      expect(healthy.status).toBe("healthy");
      expect(healthy.oldestDeliverableAt).toBeNull();
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
