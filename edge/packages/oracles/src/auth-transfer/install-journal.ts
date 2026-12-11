import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { tables } from "./snapshot.ts";

// The statement trigger holds one row lock until commit. A second auth writer
// cannot allocate event ordinals until the first commits or rolls back.
export const installJournal = Effect.fnUntraced(function* (generation: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA auth_transfer`;
  yield* sql`CREATE TABLE auth_transfer.baseline (singleton boolean PRIMARY KEY CHECK(singleton), generation text NOT NULL UNIQUE)`;
  yield* sql`INSERT INTO auth_transfer.baseline VALUES (true,${generation})`;
  yield* sql`CREATE TABLE auth_transfer.event (
    ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, txn text NOT NULL, relation text NOT NULL CHECK(relation IN ('user','account','session','verification')),
    prior jsonb, subsequent jsonb, CHECK (prior IS NOT NULL OR subsequent IS NOT NULL)
  )`;
  yield* sql`CREATE FUNCTION auth_transfer.lock_writer() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
    BEGIN
      IF TG_OP='TRUNCATE' THEN RAISE EXCEPTION 'Truncate cannot be replayed while auth rollback is armed'; END IF;
      PERFORM 1 FROM auth_transfer.baseline WHERE singleton FOR UPDATE;
      RETURN NULL;
    END $body$`;
  yield* sql`CREATE FUNCTION auth_transfer.record_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
    SET search_path=pg_catalog SET extra_float_digits=3 AS $body$
    BEGIN
      INSERT INTO auth_transfer.event(txn,relation,prior,subsequent)
        VALUES(pg_current_xact_id()::text,TG_TABLE_NAME,
          CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
      RETURN NULL;
    END $body$`;

  for (const table of tables) {
    yield* sql.unsafe(
      `CREATE TRIGGER auth_transfer_lock BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON auth."${table}" FOR EACH STATEMENT EXECUTE FUNCTION auth_transfer.lock_writer()`,
    );
    yield* sql.unsafe(
      `CREATE TRIGGER auth_transfer_record AFTER INSERT OR UPDATE OR DELETE ON auth."${table}" FOR EACH ROW EXECUTE FUNCTION auth_transfer.record_change()`,
    );
  }
});
