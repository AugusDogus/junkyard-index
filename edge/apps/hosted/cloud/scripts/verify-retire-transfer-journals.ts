import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { handleLiveAuthRequest } from "../src/account/auth-handler.ts";
import { mutateSavedSearch, SavedSearchProblem } from "../src/account/saved-searches/store.ts";
import { accountSession } from "../src/account/session.ts";
import { retireTursoRollbackJournals } from "../src/migrations/retire-turso-rollback-journals.ts";
import { applyFencedBillingChanges } from "../src/subscriptions/polar-fenced-effects.ts";

const socket = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
)(process.env.TEST_PG_SOCKET);

const pgBin = Schema.decodeUnknownSync(Schema.NonEmptyString)(process.env.TEST_PG_BIN);
const pgUrl = `postgresql://${userInfo().username}@localhost/postgres?host=${socket}`;

const undoSqlPath = new URL(
  "../src/migrations/retire-turso-rollback-journals.undo.sql",
  import.meta.url,
).pathname;

function runPsql(args: readonly string[]) {
  return execFileSync(
    join(pgBin, "psql"),
    ["-XqAt", "-v", "ON_ERROR_STOP=1", "-h", socket, "-d", "postgres", ...args],
    { encoding: "utf8" },
  ).trim();
}

function runMigrate() {
  execFileSync("bun", ["run", "migrate"], {
    env: { ...process.env, PG_MIGRATION_URL: pgUrl },
    stdio: "pipe",
  });
}

// 1. Fresh database migration (no auth_transfer schema installed yet) and repeat run.
runMigrate();

runMigrate();

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Verify migration 71 recorded and dropped alert/billing journal artifacts on a fresh DB.
  assert.deepEqual(
    yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id = 71`,
    [{ migration_id: 71, name: "retire_turso_rollback_journals" }],
  );
  assert.equal(runPsql(["-c", "SELECT to_regclass('alerts.transfer_event') IS NULL"]), "t");
  assert.equal(runPsql(["-c", "SELECT to_regclass('billing.operation_event') IS NULL"]), "t");
  assert.equal(runPsql(["-c", "SELECT to_regnamespace('auth_transfer') IS NULL"]), "t");

  // 2. Recreate exact production pre-migration-71 state: auth_transfer schema with
  //    baseline + lock triggers + all 3 journals/functions/record triggers via undo SQL.
  yield* sql`CREATE SCHEMA auth_transfer`;
  yield* sql`CREATE TABLE auth_transfer.baseline (
    singleton boolean PRIMARY KEY CHECK(singleton),
    generation text NOT NULL UNIQUE
  )`;
  yield* sql`INSERT INTO auth_transfer.baseline VALUES (true, 'prod-auth-gen')`;
  yield* sql`CREATE FUNCTION auth_transfer.lock_writer() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
    BEGIN
      IF TG_OP='TRUNCATE' THEN RAISE EXCEPTION 'Truncate cannot be replayed while auth rollback is armed'; END IF;
      PERFORM 1 FROM auth_transfer.baseline WHERE singleton FOR UPDATE;
      RETURN NULL;
    END $body$`;

  for (const table of ["user", "account", "session", "verification"]) {
    yield* sql.unsafe(
      `CREATE TRIGGER auth_transfer_lock BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON auth."${table}" FOR EACH STATEMENT EXECUTE FUNCTION auth_transfer.lock_writer()`,
    );
  }

  yield* sql`INSERT INTO alerts.transfer_generation VALUES (true, 'prod-alert-gen', 'prod-auth-gen', 'prod-digest', 42, 42, 0, 0)`;
  yield* sql`INSERT INTO billing.operation_generation VALUES (true, 'prod-billing-gen', 'prod-auth-gen', repeat('a', 64))`;

  // Run the standalone undo SQL script through real psql.
  runPsql(["-f", undoSqlPath]);

  const inspectCounts = Effect.gen(function* () {
    const [row] = yield* sql<{
      record_triggers: number;
      lock_triggers: number;
      record_functions: number;
      lock_functions: number;
      event_tables: number;
      event_sequences: number;
    }>`SELECT
      (SELECT count(*)::int FROM pg_trigger t
        WHERE NOT t.tgisinternal AND t.tgname IN ('alert_transfer_record','auth_transfer_record','billing_operation_record')) AS record_triggers,
      (SELECT count(*)::int FROM pg_trigger t
        WHERE NOT t.tgisinternal AND t.tgname IN ('alert_transfer_lock','auth_transfer_lock','billing_operation_lock')) AS lock_triggers,
      (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE (n.nspname='alerts' AND p.proname='record_transfer_change')
           OR (n.nspname='auth_transfer' AND p.proname='record_change')
           OR (n.nspname='billing' AND p.proname='record_operation_change')) AS record_functions,
      (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE (n.nspname='alerts' AND p.proname='lock_transfer_writer')
           OR (n.nspname='auth_transfer' AND p.proname='lock_writer')
           OR (n.nspname='billing' AND p.proname='lock_operation_writer')) AS lock_functions,
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE c.relkind='r' AND (
          (n.nspname='alerts' AND c.relname='transfer_event')
          OR (n.nspname='auth_transfer' AND c.relname='event')
          OR (n.nspname='billing' AND c.relname='operation_event'))) AS event_tables,
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE c.relkind='S' AND (
          (n.nspname='alerts' AND c.relname LIKE 'transfer_event_%')
          OR (n.nspname='auth_transfer' AND c.relname LIKE 'event_%')
          OR (n.nspname='billing' AND c.relname LIKE 'operation_event_%'))) AS event_sequences`;

    return row;
  });

  assert.deepEqual(yield* inspectCounts, {
    record_triggers: 9,
    lock_triggers: 9,
    record_functions: 3,
    lock_functions: 3,
    event_tables: 3,
    event_sequences: 3,
  });

  // Verify auth_transfer.record_change() retained SECURITY DEFINER, search_path, and extra_float_digits=3.
  assert.deepEqual(
    yield* sql`SELECT p.prosecdef AS secdef, p.proconfig AS config
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'auth_transfer' AND p.proname = 'record_change'`,
    [{ secdef: true, config: ["search_path=pg_catalog", "extra_float_digits=3"] }],
  );

  // Verify private permissions on recreated rollback journal tables.
  yield* sql`CREATE ROLE stage1_app_writer`;
  yield* sql`GRANT USAGE ON SCHEMA auth, alerts, billing TO stage1_app_writer`;
  yield* sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO stage1_app_writer`;

  for (const relation of [
    "auth_transfer.event",
    "alerts.transfer_event",
    "billing.operation_event",
  ]) {
    assert.throws(() => runPsql(["-c", `SET ROLE stage1_app_writer; SELECT 1 FROM ${relation}`]));
  }

  // Verify the restored triggers actively record journal rows.
  yield* sql`INSERT INTO auth."user"(id, name, email) VALUES ('undo-user', 'Undo', 'undo@example.invalid')`;
  yield* sql`INSERT INTO billing.billing_operation VALUES ('undo-user', 'checkout_open', NULL, now() + interval '1 hour')`;
  yield* sql`INSERT INTO alerts.saved_search(id, user_id, name, query, filters) VALUES ('undo-search', 'undo-user', 'Undo', 'accord', '{}')`;
  assert.equal(runPsql(["-c", "SELECT count(*) FROM auth_transfer.event"]), "1");
  assert.equal(runPsql(["-c", "SELECT count(*) FROM billing.operation_event"]), "1");
  assert.equal(runPsql(["-c", "SELECT count(*) FROM alerts.transfer_event"]), "1");
  yield* sql`DELETE FROM auth."user" WHERE id = 'undo-user'`;

  // 3. Re-apply migration 71 via PgMigrator (delete row 71, re-run migrate.ts) + direct idempotency check.
  yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 71`;
  runMigrate();
  yield* retireTursoRollbackJournals;

  assert.deepEqual(yield* inspectCounts, {
    record_triggers: 0,
    lock_triggers: 9,
    record_functions: 0,
    lock_functions: 3,
    event_tables: 0,
    event_sequences: 0,
  });

  // Verify all three singleton generation rows remain intact.
  assert.deepEqual(yield* sql`SELECT generation FROM alerts.transfer_generation WHERE singleton`, [
    { generation: "prod-alert-gen" },
  ]);
  assert.deepEqual(yield* sql`SELECT generation FROM auth_transfer.baseline WHERE singleton`, [
    { generation: "prod-auth-gen" },
  ]);
  assert.deepEqual(
    yield* sql`SELECT generation FROM billing.operation_generation WHERE singleton`,
    [{ generation: "prod-billing-gen" }],
  );

  // Verify all three *_lock triggers remain armed.
  assert.ok(Result.isFailure(yield* Effect.result(sql`TRUNCATE auth.verification`)));
  assert.ok(
    Result.isFailure(yield* Effect.result(sql`TRUNCATE alerts.search_notification_delivery`)),
  );
  assert.ok(
    Result.isFailure(yield* Effect.result(sql`TRUNCATE billing.billing_operation CASCADE`)),
  );

  // 4. End-to-end proofs of all 5 live application write paths AFTER migration 71.
  // Path 1: Sign-up (auth."user", auth.account, auth.session, auth.verification).
  const authSecret = Redacted.make("pg-stage1-auth-secret-0123456789abcdef");

  const authConfig = {
    previewMode: false,
    secret: authSecret,
    discordClientId: "fixture-discord-client",
    discordClientSecret: Redacted.make("fixture-discord-secret"),
    nightmailApiKey: Redacted.make(""),
    nightmailFromEmail: "alerts@junkyardindex.com",
    nightmailBaseUrl: "https://nightmail.invalid",
  };

  const email = "pg-stage1@example.invalid";
  const password = "Stage1-Postgres-Password!2026";

  const signUp = yield* handleLiveAuthRequest(
    new Request("https://junkyardindex.com/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://junkyardindex.com",
      },
      body: JSON.stringify({
        email,
        name: "Stage One PG",
        password,
        termsVersion: AuthPage.termsVersion,
      }),
    }),
    authConfig,
  );

  assert.equal(signUp.status, 200);

  const reset = yield* handleLiveAuthRequest(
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

  assert.equal(reset.status, 200);

  const [createdUser] = yield* sql<{ id: string }>`
    SELECT id FROM auth."user" WHERE email = ${email}`;

  assert.ok(createdUser?.id);
  const userId = createdUser.id;
  assert.deepEqual(
    yield* sql`SELECT count(*)::int AS n FROM auth.account WHERE user_id = ${userId}`,
    [{ n: 1 }],
  );
  assert.deepEqual(
    yield* sql`SELECT count(*)::int AS n FROM auth.session WHERE user_id = ${userId}`,
    [{ n: 1 }],
  );
  assert.deepEqual(
    yield* sql`SELECT count(*)::int AS n FROM auth.verification WHERE value = ${userId}`,
    [{ n: 1 }],
  );

  // Path 2: Sign-in (reads auth."user" + auth.account, writes auth.session).
  const signIn = yield* handleLiveAuthRequest(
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

  assert.equal(signIn.status, 200);

  const cookie = signIn.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Secure-better-auth.session_token="))
    ?.split(";")[0];

  assert.ok(cookie);
  assert.equal(yield* accountSession(cookie, authSecret), userId);
  assert.deepEqual(
    yield* sql`SELECT count(*)::int AS n FROM auth.session WHERE user_id = ${userId}`,
    [{ n: 2 }],
  );

  // Path 3: Saving a search (writes alerts.saved_search).
  const saved = yield* mutateSavedSearch(
    userId,
    "full",
    {
      action: "create",
      name: "PG Stage 1 Corolla",
      query: "corolla",
      filters: { makes: ["Toyota"] },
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

  assert.ok(saved.id);
  assert.deepEqual(
    yield* sql`SELECT email_alerts_enabled, email_start_sequence::int AS seq
      FROM alerts.saved_search WHERE id = ${saved.id}`,
    [{ email_alerts_enabled: true, seq: 42 }],
  );

  // Path 4: Alerts (writes alerts.search_alert_check, alerts.search_notification_intent,
  // alerts.search_notification_delivery).
  yield* sql`INSERT INTO alerts.search_alert_check
    (id, day, status, checked_through, search_cursor, started_at, last_progress_at)
    VALUES ('pg-check-1', '2026-12-26', 'running', now(), ${saved.id}, now(), now())`;
  yield* sql`UPDATE alerts.search_alert_check
    SET status = 'complete', completed_at = now() WHERE id = 'pg-check-1'`;
  yield* sql`INSERT INTO alerts.search_notification_intent
    (id, alert_check_id, publication_sequence, saved_search_id, user_id, channel,
     search_match_version, channel_config_version, payload)
    VALUES ('pg-intent-1', 'pg-check-1', 42, ${saved.id}, ${userId}, 'email', 1, 1, '{}')`;
  yield* sql`INSERT INTO alerts.search_notification_delivery
    (user_id, channel, delivered_at) VALUES (${userId}, 'email', now())`;
  yield* sql`UPDATE alerts.search_notification_delivery
    SET delivered_at = now() + interval '1 minute' WHERE user_id = ${userId} AND channel = 'email'`;

  // Path 5: Billing writes (billing.billing_operation, billing.stripe_customer, and
  // polar-fenced-effects.ts applyFencedBillingChanges).
  yield* sql`INSERT INTO billing.billing_operation
    (user_id, state, token, expires_at)
    VALUES (${userId}, 'checkout_open', NULL, now() + interval '1 hour')`;
  yield* sql`INSERT INTO billing.checkout_origin (user_id, checkout_id)
    VALUES (${userId}, 'pg-stage1-checkout')`;

  yield* applyFencedBillingChanges(
    {
      type: "subscription.created",
      deliveryId: "pg-sub-created",
      digest: "b".repeat(64),
      occurredAt: "2026-12-26T12:00:00Z",
      organizationId: "fixture-org",
      externalId: userId,
      customerId: "polar-pg-cust",
      subscriptionId: "polar-pg-sub",
      checkoutId: "pg-stage1-checkout",
      productId: "prod-full",
    },
    "full",
  );
  assert.deepEqual(
    yield* sql`SELECT state FROM billing.billing_operation WHERE user_id = ${userId}`,
    [{ state: "checkout_completed" }],
  );
  assert.deepEqual(
    yield* sql`SELECT count(*)::int AS n FROM billing.checkout_origin WHERE user_id = ${userId}`,
    [{ n: 0 }],
  );

  yield* applyFencedBillingChanges(
    {
      type: "customer.state_changed",
      deliveryId: "pg-downgrade",
      digest: "c".repeat(64),
      occurredAt: "2026-12-26T12:05:00Z",
      organizationId: "fixture-org",
      externalId: userId,
      customerId: "polar-pg-cust",
      productIds: [],
    },
    "free",
  );
  assert.deepEqual(
    yield* sql`SELECT email_alerts_enabled FROM alerts.saved_search WHERE id = ${saved.id}`,
    [{ email_alerts_enabled: false }],
  );
  assert.deepEqual(
    yield* sql`SELECT status FROM alerts.search_notification_intent WHERE id = 'pg-intent-1'`,
    [{ status: "cancelled" }],
  );

  yield* sql`INSERT INTO billing.stripe_customer
    (user_id, customer_id, live, overview, subscription, paid_until, synced_at, digest)
    VALUES (${userId}, 'cus_pg_stage1', true, 'active-full', '{}', now() + interval '30 days', now(), repeat('d', 64))`;
  assert.deepEqual(
    yield* sql`SELECT overview FROM billing.stripe_customer WHERE user_id = ${userId}`,
    [{ overview: "active-full" }],
  );

  yield* Effect.logInfo(
    "Verified migration 71, SQL undo roundtrip, preserved *_lock triggers and singletons, and all 5 live write paths.",
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const dir = yield* Config.String("TEST_PG_SOCKET");

    yield* verify.pipe(
      Effect.provide(
        PgClient.layer({
          path: join(dir, ".s.PGSQL.5432"),
          database: "postgres",
          maxConnections: 1,
          prepare: false,
        }),
      ),
    );
  }),
);
