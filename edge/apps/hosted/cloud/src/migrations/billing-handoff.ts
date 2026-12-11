import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createBillingHandoff = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA billing`;
  yield* sql`CREATE TABLE billing.billing_operation (
    user_id text PRIMARY KEY REFERENCES auth."user"(id) ON DELETE CASCADE,
    state text NOT NULL, token text, expires_at timestamptz(3) NOT NULL,
    CHECK ((state IN ('checkout_open','checkout_completed') AND token IS NULL) OR
      (state IN ('checkout_claimed','checkout_completed_claimed','deleting') AND token IS NOT NULL)))`;
  // The checkout owner binds a Polar checkout only after receiving its ID. Changing the
  // local operation invalidates the association, including reuse of an expired claim.
  yield* sql`CREATE TABLE billing.checkout_origin (
    user_id text PRIMARY KEY REFERENCES billing.billing_operation(user_id) ON DELETE CASCADE,
    checkout_id text NOT NULL UNIQUE)`;
  yield* sql`CREATE FUNCTION billing.clear_checkout_origin() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
    SET search_path=pg_catalog AS $body$ BEGIN
      DELETE FROM billing.checkout_origin WHERE user_id=OLD.user_id;
      RETURN NULL;
    END $body$`;
  yield* sql`CREATE TRIGGER clear_checkout_origin AFTER UPDATE ON billing.billing_operation
    FOR EACH ROW EXECUTE FUNCTION billing.clear_checkout_origin()`;
  yield* sql`CREATE TABLE billing.operation_generation (
    singleton boolean PRIMARY KEY CHECK(singleton),generation text NOT NULL UNIQUE,auth_generation text NOT NULL,
    source_backup_sha256 text NOT NULL CHECK(source_backup_sha256 ~ '^[0-9a-f]{64}$'))`;
  yield* sql`CREATE TABLE billing.operation_event (
    ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, txn text NOT NULL,
    relation text NOT NULL CHECK(relation='billing_operation'), prior jsonb, subsequent jsonb,
    CHECK(prior IS NOT NULL OR subsequent IS NOT NULL))`;
  yield* sql`CREATE FUNCTION billing.lock_operation_writer() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
    SET search_path=pg_catalog AS $body$ BEGIN
      PERFORM 1 FROM billing.operation_generation WHERE singleton FOR UPDATE;
      IF FOUND AND TG_OP='TRUNCATE' THEN RAISE EXCEPTION 'Cannot truncate fenced billing operations'; END IF;
      RETURN NULL;
    END $body$`;
  yield* sql`CREATE FUNCTION billing.record_operation_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
    SET search_path=pg_catalog AS $body$ BEGIN
      IF EXISTS(SELECT 1 FROM billing.operation_generation WHERE singleton) THEN
        INSERT INTO billing.operation_event(txn,relation,prior,subsequent)
        VALUES(pg_current_xact_id()::text,TG_TABLE_NAME,CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
      END IF;
      RETURN NULL;
    END $body$`;
  yield* sql`CREATE TRIGGER billing_operation_lock BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON billing.billing_operation
    FOR EACH STATEMENT EXECUTE FUNCTION billing.lock_operation_writer()`;
  yield* sql`CREATE TRIGGER billing_operation_record AFTER INSERT OR UPDATE OR DELETE ON billing.billing_operation
    FOR EACH ROW EXECUTE FUNCTION billing.record_operation_change()`;
  yield* sql`CREATE TABLE billing.polar_generation (
    singleton boolean PRIMARY KEY CHECK(singleton), environment text NOT NULL CHECK(environment IN ('production','sandbox')),
    organization_id text NOT NULL, receipt_digest text NOT NULL CHECK(receipt_digest ~ '^[0-9a-f]{64}$'),
    read_start timestamptz NOT NULL, read_end timestamptz NOT NULL CHECK(read_end>=read_start))`;
  yield* sql`CREATE TABLE billing.polar_product (
    product_id text PRIMARY KEY, tier text NOT NULL CHECK(tier IN ('lite','full')))`;
  yield* sql`CREATE TABLE billing.polar_customer (
    user_id text PRIMARY KEY REFERENCES auth."user"(id) ON DELETE CASCADE, customer_id text UNIQUE,
    tier text NOT NULL CHECK(tier IN ('free','lite','full')), state_at timestamptz,
    state_products jsonb, CHECK((state_at IS NULL)=(state_products IS NULL)),
    CHECK(customer_id IS NOT NULL OR tier='free'))`;
  yield* sql`CREATE TABLE billing.polar_unbound_customer (
    customer_id text PRIMARY KEY, deleted_at text)`;
  // Keep receipts when an account is deleted. A late delivery must not attach to a new account.
  yield* sql`CREATE TABLE billing.polar_subscription (
    subscription_id text PRIMARY KEY, user_id text, customer_id text NOT NULL, product_id text NOT NULL REFERENCES billing.polar_product,
    baseline_status text, baseline_active boolean, CHECK((baseline_status IS NULL)=(baseline_active IS NULL)),
    CHECK(user_id IS NOT NULL OR (baseline_active IS FALSE AND baseline_status IN ('canceled','incomplete_expired','unpaid'))))`;
  yield* sql`CREATE TABLE billing.polar_delivery (
    delivery_id text PRIMARY KEY, digest text NOT NULL CHECK(digest ~ '^[0-9a-f]{64}$'),
    event jsonb NOT NULL, outcome text NOT NULL CHECK(outcome IN ('applied','stale','repeated')),
    received_at timestamptz NOT NULL DEFAULT clock_timestamp())`;
  // Intent-only outbox. Rehearsal consumers cannot charge, send analytics or contact anyone.
  yield* sql`CREATE TABLE billing.polar_effect (
    delivery_id text NOT NULL REFERENCES billing.polar_delivery, kind text NOT NULL CHECK(kind IN
      ('checkout_completion','subscription_created','conversion','subscription_state_changed','disable_alerts')),
    PRIMARY KEY(delivery_id,kind))`;
});
