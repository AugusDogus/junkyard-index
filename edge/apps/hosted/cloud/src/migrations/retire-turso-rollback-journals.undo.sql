-- Schema undo for migration 71_retire_turso_rollback_journals.
-- Recreates the three Turso rollback journal tables, their three recording
-- trigger functions, and all nine *_record triggers with original definitions
-- and private table permissions. Does not modify *_lock triggers or singleton
-- generation tables.
--
-- Note: to re-apply migration 71 via PgMigrator after running this undo,
-- delete migration_id = 71 from effect_sql_migrations first.

BEGIN;

CREATE TABLE IF NOT EXISTS alerts.transfer_event (
  ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  txn text NOT NULL,
  relation text NOT NULL CHECK(relation IN ('saved_search','search_alert_check','search_notification_intent','search_notification_delivery')),
  prior jsonb,
  subsequent jsonb,
  CHECK(prior IS NOT NULL OR subsequent IS NOT NULL)
);
REVOKE ALL ON TABLE alerts.transfer_event FROM PUBLIC;

CREATE OR REPLACE FUNCTION alerts.record_transfer_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
  BEGIN
    IF EXISTS(SELECT 1 FROM alerts.transfer_generation WHERE singleton) THEN
      INSERT INTO alerts.transfer_event(txn,relation,prior,subsequent) VALUES(
        pg_current_xact_id()::text,TG_TABLE_NAME,
        CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
        CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
    END IF;
    RETURN NULL;
  END $body$;

DROP TRIGGER IF EXISTS alert_transfer_record ON alerts."saved_search";
CREATE TRIGGER alert_transfer_record AFTER INSERT OR UPDATE OR DELETE ON alerts."saved_search"
  FOR EACH ROW EXECUTE FUNCTION alerts.record_transfer_change();

DROP TRIGGER IF EXISTS alert_transfer_record ON alerts."search_alert_check";
CREATE TRIGGER alert_transfer_record AFTER INSERT OR UPDATE OR DELETE ON alerts."search_alert_check"
  FOR EACH ROW EXECUTE FUNCTION alerts.record_transfer_change();

DROP TRIGGER IF EXISTS alert_transfer_record ON alerts."search_notification_intent";
CREATE TRIGGER alert_transfer_record AFTER INSERT OR UPDATE OR DELETE ON alerts."search_notification_intent"
  FOR EACH ROW EXECUTE FUNCTION alerts.record_transfer_change();

DROP TRIGGER IF EXISTS alert_transfer_record ON alerts."search_notification_delivery";
CREATE TRIGGER alert_transfer_record AFTER INSERT OR UPDATE OR DELETE ON alerts."search_notification_delivery"
  FOR EACH ROW EXECUTE FUNCTION alerts.record_transfer_change();

CREATE SCHEMA IF NOT EXISTS auth_transfer;
REVOKE ALL ON SCHEMA auth_transfer FROM PUBLIC;

CREATE TABLE IF NOT EXISTS auth_transfer.event (
  ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  txn text NOT NULL,
  relation text NOT NULL CHECK(relation IN ('user','account','session','verification')),
  prior jsonb,
  subsequent jsonb,
  CHECK (prior IS NOT NULL OR subsequent IS NOT NULL)
);
REVOKE ALL ON TABLE auth_transfer.event FROM PUBLIC;

CREATE OR REPLACE FUNCTION auth_transfer.record_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET extra_float_digits=3 AS $body$
  BEGIN
    INSERT INTO auth_transfer.event(txn,relation,prior,subsequent)
      VALUES(pg_current_xact_id()::text,TG_TABLE_NAME,
        CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
        CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
    RETURN NULL;
  END $body$;

DROP TRIGGER IF EXISTS auth_transfer_record ON auth."user";
CREATE TRIGGER auth_transfer_record AFTER INSERT OR UPDATE OR DELETE ON auth."user"
  FOR EACH ROW EXECUTE FUNCTION auth_transfer.record_change();

DROP TRIGGER IF EXISTS auth_transfer_record ON auth."account";
CREATE TRIGGER auth_transfer_record AFTER INSERT OR UPDATE OR DELETE ON auth."account"
  FOR EACH ROW EXECUTE FUNCTION auth_transfer.record_change();

DROP TRIGGER IF EXISTS auth_transfer_record ON auth."session";
CREATE TRIGGER auth_transfer_record AFTER INSERT OR UPDATE OR DELETE ON auth."session"
  FOR EACH ROW EXECUTE FUNCTION auth_transfer.record_change();

DROP TRIGGER IF EXISTS auth_transfer_record ON auth."verification";
CREATE TRIGGER auth_transfer_record AFTER INSERT OR UPDATE OR DELETE ON auth."verification"
  FOR EACH ROW EXECUTE FUNCTION auth_transfer.record_change();

CREATE TABLE IF NOT EXISTS billing.operation_event (
  ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  txn text NOT NULL,
  relation text NOT NULL CHECK(relation='billing_operation'),
  prior jsonb,
  subsequent jsonb,
  CHECK(prior IS NOT NULL OR subsequent IS NOT NULL)
);
REVOKE ALL ON TABLE billing.operation_event FROM PUBLIC;

CREATE OR REPLACE FUNCTION billing.record_operation_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
  BEGIN
    IF EXISTS(SELECT 1 FROM billing.operation_generation WHERE singleton) THEN
      INSERT INTO billing.operation_event(txn,relation,prior,subsequent)
      VALUES(pg_current_xact_id()::text,TG_TABLE_NAME,CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
        CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
    END IF;
    RETURN NULL;
  END $body$;

DROP TRIGGER IF EXISTS billing_operation_record ON billing.billing_operation;
CREATE TRIGGER billing_operation_record AFTER INSERT OR UPDATE OR DELETE ON billing.billing_operation
  FOR EACH ROW EXECUTE FUNCTION billing.record_operation_change();

COMMIT;
