import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createAlertHandoff = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE alerts.search_notification_delivery (
    user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    channel text NOT NULL CHECK(channel IN ('email','discord')), delivered_at timestamptz(3) NOT NULL,
    PRIMARY KEY(user_id,channel))`;
  yield* sql`CREATE TABLE alerts.transfer_generation (
    singleton boolean PRIMARY KEY CHECK(singleton), generation text NOT NULL UNIQUE,
    auth_generation text NOT NULL, dependency_digest text NOT NULL,
    source_sequence bigint NOT NULL CHECK(source_sequence>=0),
    current_sequence bigint NOT NULL CHECK(current_sequence>=source_sequence),
    projected_change bigint NOT NULL CHECK(projected_change>=0),
    allocated_change bigint NOT NULL CHECK(allocated_change>=projected_change))`;
  yield* sql`CREATE TABLE alerts.legacy_projector_checkpoint (
    name text PRIMARY KEY, source_record jsonb NOT NULL CHECK(jsonb_typeof(source_record)='object' AND source_record->>'name'=name))`;
  yield* sql`CREATE TABLE alerts.legacy_change_outbox (
    id bigint PRIMARY KEY, source_record jsonb NOT NULL CHECK(jsonb_typeof(source_record)='object' AND source_record->>'id'=id::text))`;
  yield* sql`CREATE TABLE alerts.transfer_event (
    ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, txn text NOT NULL,
    relation text NOT NULL CHECK(relation IN ('saved_search','search_alert_check','search_notification_intent','search_notification_delivery')),
    prior jsonb, subsequent jsonb, CHECK(prior IS NOT NULL OR subsequent IS NOT NULL))`;
  yield* sql`CREATE TABLE alerts.search_publication (
    sequence bigint PRIMARY KEY CHECK(sequence>0), source text NOT NULL,yard text NOT NULL,day date NOT NULL,
    committed_at bigint NOT NULL, digest text NOT NULL, UNIQUE(source,yard,day),
    FOREIGN KEY(source,yard,day) REFERENCES inventory.crawl_publication(source,yard,day))`;
  yield* sql`CREATE FUNCTION alerts.current_publication_sequence() RETURNS bigint LANGUAGE sql STABLE
    AS $body$ SELECT current_sequence FROM alerts.transfer_generation WHERE singleton $body$`;
  yield* sql`CREATE FUNCTION alerts.record_publication() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
    DECLARE next_sequence bigint;
    BEGIN
      UPDATE alerts.transfer_generation SET current_sequence=current_sequence+1
        WHERE singleton RETURNING current_sequence INTO next_sequence;
      IF FOUND THEN
        IF NEW.committed_at IS NULL THEN RAISE EXCEPTION 'Searchable publication lacks its commit timestamp'; END IF;
        INSERT INTO alerts.search_publication VALUES(next_sequence,NEW.source,NEW.yard,NEW.day,NEW.committed_at,NEW.digest);
      END IF;
      RETURN NULL;
    END $body$`;
  // The crawler inserts this receipt after updating inventory, search rows and facets in the same transaction.
  yield* sql`CREATE TRIGGER advance_alert_publication AFTER INSERT ON inventory.crawl_publication
    FOR EACH ROW EXECUTE FUNCTION alerts.record_publication()`;
  yield* sql`CREATE FUNCTION alerts.lock_transfer_writer() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
    BEGIN
      PERFORM 1 FROM alerts.transfer_generation WHERE singleton FOR UPDATE;
      IF FOUND AND TG_OP='TRUNCATE' THEN RAISE EXCEPTION 'Fenced alert rollback requires journaled deletes'; END IF;
      RETURN NULL;
    END $body$`;
  yield* sql`CREATE FUNCTION alerts.record_transfer_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
    BEGIN
      IF EXISTS(SELECT 1 FROM alerts.transfer_generation WHERE singleton) THEN
        INSERT INTO alerts.transfer_event(txn,relation,prior,subsequent) VALUES(
          pg_current_xact_id()::text,TG_TABLE_NAME,
          CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
      END IF;
      RETURN NULL;
    END $body$`;

  for (const table of [
    "saved_search",
    "search_alert_check",
    "search_notification_intent",
    "search_notification_delivery",
  ]) {
    yield* sql.unsafe(
      `CREATE TRIGGER alert_transfer_lock BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON alerts."${table}" FOR EACH STATEMENT EXECUTE FUNCTION alerts.lock_transfer_writer()`,
    );
    yield* sql.unsafe(
      `CREATE TRIGGER alert_transfer_record AFTER INSERT OR UPDATE OR DELETE ON alerts."${table}" FOR EACH ROW EXECUTE FUNCTION alerts.record_transfer_change()`,
    );
  }
});
