import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { Effect, Redacted, Result } from "effect";
import { SqlClient } from "effect/sql";
import { readFileSync } from "node:fs";
import { handleLiveAuthRequest } from "../account/auth-handler.ts";
import { mutateSavedSearch, SavedSearchProblem } from "../account/saved-searches/store.ts";
import { accountSession } from "../account/session.ts";
import { applyFencedBillingChanges } from "../subscriptions/polar-fenced-effects.ts";
import { createAlertHandoff } from "./alert-handoff.ts";
import { createAlertPreferences } from "./alert-preferences.ts";
import { addSavedSearchAlertPause } from "./saved-search-alert-pause.ts";
import { createAuth } from "./auth.ts";
import { createBillingHandoff } from "./billing-handoff.ts";
import { createCrawlerPublication } from "./crawler-publication.ts";
import { createInventory } from "./inventory.ts";
import { retireTursoRollbackJournals } from "./retire-turso-rollback-journals.ts";
import { createStripeBilling } from "./stripe.ts";

const undoSqlPath = new URL("./retire-turso-rollback-journals.undo.sql", import.meta.url);

// Split the standalone undo SQL script on top-level semicolons while keeping
// dollar-quoted plpgsql function bodies intact.
function splitSqlStatements(source: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inDollarBody = false;

  for (let i = 0; i < source.length; i += 1) {
    if (source.startsWith("$body$", i)) {
      inDollarBody = !inDollarBody;
      current += "$body$";
      i += "$body$".length - 1;
      continue;
    }

    if (!inDollarBody && source.startsWith("--", i)) {
      const newline = source.indexOf("\n", i);

      if (newline === -1) break;
      i = newline;
      continue;
    }

    const ch = source[i];

    if (!inDollarBody && ch === ";") {
      const trimmed = current.trim();

      if (trimmed && trimmed !== "BEGIN" && trimmed !== "COMMIT") {
        statements.push(trimmed);
      }

      current = "";
      continue;
    }

    current += ch;
  }

  const tail = current.trim();

  if (tail && tail !== "BEGIN" && tail !== "COMMIT") {
    statements.push(tail);
  }

  return statements;
}

const installProductionAuthTransfer = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA auth_transfer`;
  yield* sql`CREATE TABLE auth_transfer.baseline (
    singleton boolean PRIMARY KEY CHECK(singleton),
    generation text NOT NULL UNIQUE
  )`;
  yield* sql`INSERT INTO auth_transfer.baseline VALUES (true, 'auth-gen-1')`;
  yield* sql`CREATE TABLE auth_transfer.event (
    ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    txn text NOT NULL,
    relation text NOT NULL CHECK(relation IN ('user','account','session','verification')),
    prior jsonb,
    subsequent jsonb,
    CHECK (prior IS NOT NULL OR subsequent IS NOT NULL)
  )`;
  yield* sql`CREATE FUNCTION auth_transfer.lock_writer() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
    BEGIN
      IF TG_OP='TRUNCATE' THEN RAISE EXCEPTION 'Truncate cannot be replayed while auth rollback is armed'; END IF;
      PERFORM 1 FROM auth_transfer.baseline WHERE singleton FOR UPDATE;
      RETURN NULL;
    END $body$`;
  yield* sql`CREATE FUNCTION auth_transfer.record_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET extra_float_digits=3 AS $body$
    BEGIN
      INSERT INTO auth_transfer.event(txn,relation,prior,subsequent)
        VALUES(pg_current_xact_id()::text,TG_TABLE_NAME,
          CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
      RETURN NULL;
    END $body$`;

  for (const table of ["user", "account", "session", "verification"]) {
    yield* sql.unsafe(
      `CREATE TRIGGER auth_transfer_lock BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON auth."${table}" FOR EACH STATEMENT EXECUTE FUNCTION auth_transfer.lock_writer()`,
    );
    yield* sql.unsafe(
      `CREATE TRIGGER auth_transfer_record AFTER INSERT OR UPDATE OR DELETE ON auth."${table}" FOR EACH ROW EXECUTE FUNCTION auth_transfer.record_change()`,
    );
  }
});

const inspectState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const recordTriggers = yield* sql<{ schema: string; tbl: string; trg: string }>`
    SELECT n.nspname AS schema, c.relname AS tbl, t.tgname AS trg
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal
      AND t.tgname IN ('alert_transfer_record', 'auth_transfer_record', 'billing_operation_record')
    ORDER BY 1, 2, 3`;

  const lockTriggers = yield* sql<{ schema: string; tbl: string; trg: string }>`
    SELECT n.nspname AS schema, c.relname AS tbl, t.tgname AS trg
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal
      AND t.tgname IN ('alert_transfer_lock', 'auth_transfer_lock', 'billing_operation_lock')
    ORDER BY 1, 2, 3`;

  const recordFunctions = yield* sql<{
    schema: string;
    name: string;
    secdef: boolean;
    config: readonly string[] | null;
  }>`
    SELECT n.nspname AS schema, p.proname AS name, p.prosecdef AS secdef, p.proconfig AS config
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname = 'alerts' AND p.proname = 'record_transfer_change')
       OR (n.nspname = 'auth_transfer' AND p.proname = 'record_change')
       OR (n.nspname = 'billing' AND p.proname = 'record_operation_change')
    ORDER BY 1, 2`;

  const lockFunctions = yield* sql<{ schema: string; name: string }>`
    SELECT n.nspname AS schema, p.proname AS name
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname = 'alerts' AND p.proname = 'lock_transfer_writer')
       OR (n.nspname = 'auth_transfer' AND p.proname = 'lock_writer')
       OR (n.nspname = 'billing' AND p.proname = 'lock_operation_writer')
    ORDER BY 1, 2`;

  const eventTables = yield* sql<{ schema: string; name: string }>`
    SELECT n.nspname AS schema, c.relname AS name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE (n.nspname = 'alerts' AND c.relname = 'transfer_event')
       OR (n.nspname = 'auth_transfer' AND c.relname = 'event')
       OR (n.nspname = 'billing' AND c.relname = 'operation_event')
    ORDER BY 1, 2`;

  const singletons = yield* sql<{ name: string; count: number }>`
    SELECT 'alerts.transfer_generation' AS name, count(*)::int AS count FROM alerts.transfer_generation
    UNION ALL
    SELECT 'auth_transfer.baseline', count(*)::int FROM auth_transfer.baseline
    UNION ALL
    SELECT 'billing.operation_generation', count(*)::int FROM billing.operation_generation
    ORDER BY 1`;

  return {
    recordTriggers,
    lockTriggers,
    recordFunctions,
    lockFunctions,
    eventTables,
    singletons,
  };
});

test("migration 71 drops only *_record triggers, record_* functions, and *_event tables; undo roundtrips cleanly; live write paths succeed", async () => {
  const undoStatements = splitSqlStatements(readFileSync(undoSqlPath, "utf8"));
  expect(undoStatements.length).toBeGreaterThan(10);

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createCrawlerPublication;
      yield* createAuth;
      yield* createAlertPreferences;
      yield* addSavedSearchAlertPause;
      yield* createAlertHandoff;
      yield* createBillingHandoff;
      yield* createStripeBilling;
      yield* installProductionAuthTransfer;

      yield* sql`INSERT INTO alerts.transfer_generation VALUES (true, 'alert-gen-1', 'auth-gen-1', 'digest-1', 10, 10, 0, 0)`;
      yield* sql`INSERT INTO billing.operation_generation VALUES (true, 'billing-gen-1', 'auth-gen-1', repeat('a', 64))`;

      const before = yield* inspectState;
      expect(before.recordTriggers).toHaveLength(9);
      expect(before.lockTriggers).toHaveLength(9);
      expect(before.recordFunctions).toHaveLength(3);
      expect(before.lockFunctions).toHaveLength(3);
      expect(before.eventTables).toHaveLength(3);
      expect(before.singletons).toEqual([
        { name: "alerts.transfer_generation", count: 1 },
        { name: "auth_transfer.baseline", count: 1 },
        { name: "billing.operation_generation", count: 1 },
      ]);

      // Apply migration 71.
      yield* retireTursoRollbackJournals;
      const afterApply = yield* inspectState;
      expect(afterApply.recordTriggers).toEqual([]);
      expect(afterApply.recordFunctions).toEqual([]);
      expect(afterApply.eventTables).toEqual([]);
      expect(afterApply.lockTriggers).toEqual(before.lockTriggers);
      expect(afterApply.lockFunctions).toEqual(before.lockFunctions);
      expect(afterApply.singletons).toEqual(before.singletons);

      // Run schema undo SQL and verify exact recreation.
      for (const statement of undoStatements) {
        yield* sql.unsafe(statement);
      }

      const afterUndo = yield* inspectState;
      expect(afterUndo).toEqual(before);

      // Verify restored triggers record journal rows again before re-applying migration 71.
      yield* sql`INSERT INTO auth."user"(id, name, email) VALUES ('undo-probe', 'Probe', 'probe@example.invalid')`;
      yield* sql`INSERT INTO billing.billing_operation VALUES ('undo-probe', 'checkout_open', NULL, now() + interval '1 hour')`;
      yield* sql`INSERT INTO alerts.saved_search(id, user_id, name, query, filters) VALUES ('undo-search', 'undo-probe', 'Probe', 'civic', '{}')`;
      expect(yield* sql`SELECT count(*)::int AS n FROM auth_transfer.event`).toEqual([{ n: 1 }]);
      expect(yield* sql`SELECT count(*)::int AS n FROM billing.operation_event`).toEqual([
        { n: 1 },
      ]);
      expect(yield* sql`SELECT count(*)::int AS n FROM alerts.transfer_event`).toEqual([{ n: 1 }]);
      yield* sql`DELETE FROM auth."user" WHERE id = 'undo-probe'`;

      // Re-apply migration 71 twice to prove full roundtrip and idempotency.
      yield* retireTursoRollbackJournals;
      yield* retireTursoRollbackJournals;
      const afterReapply = yield* inspectState;
      expect(afterReapply).toEqual(afterApply);

      // Verify all three *_lock triggers remain armed (TRUNCATE is still rejected).
      expect(Result.isFailure(yield* Effect.result(sql`TRUNCATE auth.verification`))).toBe(true);
      expect(
        Result.isFailure(yield* Effect.result(sql`TRUNCATE alerts.search_notification_delivery`)),
      ).toBe(true);
      expect(
        Result.isFailure(yield* Effect.result(sql`TRUNCATE billing.billing_operation CASCADE`)),
      ).toBe(true);

      // 1. Sign-up (writes auth."user", auth.account, auth.session, auth.verification).
      const authSecret = Redacted.make("test-auth-secret-stage1-migration-71-0123456789");

      const authConfig = {
        previewMode: false,
        secret: authSecret,
        discordClientId: "fixture-discord-client",
        discordClientSecret: Redacted.make("fixture-discord-secret"),
        nightmailApiKey: Redacted.make(""),
        nightmailFromEmail: "alerts@junkyardindex.com",
        nightmailBaseUrl: "https://nightmail.invalid",
      };

      const email = "stage1@example.invalid";
      const password = "Stage1-Test-Password!2026";

      const signUpResponse = yield* handleLiveAuthRequest(
        new Request("https://junkyardindex.com/api/auth/sign-up/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://junkyardindex.com",
          },
          body: JSON.stringify({
            email,
            name: "Stage One",
            password,
            termsVersion: AuthPage.termsVersion,
          }),
        }),
        authConfig,
      );

      expect(signUpResponse.status).toBe(200);

      const resetResponse = yield* handleLiveAuthRequest(
        new Request("https://junkyardindex.com/api/auth/request-password-reset", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://junkyardindex.com",
          },
          body: JSON.stringify({ email, redirectTo: "https://junkyardindex.com/auth/reset" }),
        }),
        authConfig,
      );

      expect(resetResponse.status).toBe(200);

      const [createdUser] = yield* sql<{ id: string }>`
        SELECT id FROM auth."user" WHERE email = ${email}`;

      expect(createdUser?.id).toBeTruthy();
      const userId = createdUser?.id ?? "";

      expect(
        yield* sql`SELECT count(*)::int AS n FROM auth.account WHERE user_id = ${userId}`,
      ).toEqual([{ n: 1 }]);
      expect(
        yield* sql`SELECT count(*)::int AS n FROM auth.session WHERE user_id = ${userId}`,
      ).toEqual([{ n: 1 }]);
      expect(
        yield* sql`SELECT count(*)::int AS n FROM auth.verification WHERE value = ${userId}`,
      ).toEqual([{ n: 1 }]);

      // 2. Sign-in (reads auth."user" + auth.account, writes a new auth.session).
      const signInResponse = yield* handleLiveAuthRequest(
        new Request("https://junkyardindex.com/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://junkyardindex.com",
          },
          body: JSON.stringify({ email, password }),
        }),
        authConfig,
      );

      expect(signInResponse.status).toBe(200);

      const sessionCookie = signInResponse.headers
        .getSetCookie()
        .find((value) => value.startsWith("__Secure-better-auth.session_token="))
        ?.split(";")[0];

      expect(sessionCookie).toBeTruthy();
      expect(yield* accountSession(sessionCookie ?? "", authSecret)).toBe(userId);
      expect(
        yield* sql`SELECT count(*)::int AS n FROM auth.session WHERE user_id = ${userId}`,
      ).toEqual([{ n: 2 }]);

      // 3. Saving a search (writes alerts.saved_search).
      const saved = yield* mutateSavedSearch(
        userId,
        "full",
        {
          action: "create",
          name: "Stage 1 Civic",
          query: "civic",
          filters: { makes: ["Honda"] },
          emailAlertsEnabled: true,
        },
        Effect.gen(function* () {
          const [cursor] = yield* sql<{ cursor: number }>`
            SELECT alerts.current_publication_sequence()::int AS cursor`;

          return cursor?.cursor ?? 0;
        }).pipe(
          Effect.mapError(
            () =>
              new SavedSearchProblem({
                status: 503,
                message: "Publication cursor query failed.",
              }),
          ),
        ),
      );

      expect(saved.id).toBeTruthy();
      expect(
        yield* sql`SELECT email_alerts_enabled, email_start_sequence::int AS seq
          FROM alerts.saved_search WHERE id = ${saved.id}`,
      ).toEqual([{ email_alerts_enabled: true, seq: 10 }]);

      // 4. Alerts (writes alerts.search_alert_check, alerts.search_notification_intent,
      //    alerts.search_notification_delivery).
      yield* sql`INSERT INTO alerts.search_alert_check
        (id, day, status, checked_through, search_cursor, started_at, last_progress_at)
        VALUES ('stage1-check', '2026-12-26', 'running', now(), ${saved.id}, now(), now())`;
      yield* sql`UPDATE alerts.search_alert_check
        SET status = 'complete', completed_at = now() WHERE id = 'stage1-check'`;
      yield* sql`INSERT INTO alerts.search_notification_intent
        (id, alert_check_id, publication_sequence, saved_search_id, user_id, channel,
         search_match_version, channel_config_version, payload)
        VALUES ('stage1-intent', 'stage1-check', 10, ${saved.id}, ${userId}, 'email', 1, 1, '{}')`;
      yield* sql`INSERT INTO alerts.search_notification_delivery
        (user_id, channel, delivered_at) VALUES (${userId}, 'email', now())`;
      yield* sql`UPDATE alerts.search_notification_delivery
        SET delivered_at = now() + interval '1 minute' WHERE user_id = ${userId} AND channel = 'email'`;

      // 5. Billing writes (billing.billing_operation, billing.stripe_customer, and
      //    polar-fenced-effects.ts applyFencedBillingChanges).
      yield* sql`INSERT INTO billing.billing_operation
        (user_id, state, token, expires_at)
        VALUES (${userId}, 'checkout_open', NULL, now() + interval '1 hour')`;
      yield* sql`INSERT INTO billing.checkout_origin (user_id, checkout_id)
        VALUES (${userId}, 'stage1-checkout-id')`;

      yield* applyFencedBillingChanges(
        {
          type: "subscription.created",
          deliveryId: "stage1-sub-created",
          digest: "b".repeat(64),
          occurredAt: "2026-12-26T12:00:00Z",
          organizationId: "fixture-org",
          externalId: userId,
          customerId: "polar-cust-1",
          subscriptionId: "polar-sub-1",
          checkoutId: "stage1-checkout-id",
          productId: "prod-full",
        },
        "full",
      );
      expect(
        yield* sql`SELECT state FROM billing.billing_operation WHERE user_id = ${userId}`,
      ).toEqual([{ state: "checkout_completed" }]);
      expect(
        yield* sql`SELECT count(*)::int AS n FROM billing.checkout_origin WHERE user_id = ${userId}`,
      ).toEqual([{ n: 0 }]);

      yield* sql`UPDATE alerts.saved_search SET discord_alerts_paused_for_billing = true WHERE id = ${saved.id}`;
      yield* applyFencedBillingChanges(
        {
          type: "customer.state_changed",
          deliveryId: "stage1-downgrade",
          digest: "c".repeat(64),
          occurredAt: "2026-12-26T12:05:00Z",
          organizationId: "fixture-org",
          externalId: userId,
          customerId: "polar-cust-1",
          productIds: [],
        },
        "free",
      );
      expect(
        yield* sql`SELECT email_alerts_enabled, discord_alerts_paused_for_billing AS paused
          FROM alerts.saved_search WHERE id = ${saved.id}`,
      ).toEqual([{ email_alerts_enabled: false, paused: false }]);
      expect(
        yield* sql`SELECT status FROM alerts.search_notification_intent WHERE id = 'stage1-intent'`,
      ).toEqual([{ status: "cancelled" }]);

      yield* sql`INSERT INTO billing.stripe_customer
        (user_id, customer_id, live, overview, subscription, paid_until, synced_at, digest)
        VALUES (${userId}, 'cus_stage1', true, 'active-full', '{}', now() + interval '30 days', now(), repeat('d', 64))`;
      expect(
        yield* sql`SELECT overview FROM billing.stripe_customer WHERE user_id = ${userId}`,
      ).toEqual([{ overview: "active-full" }]);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
