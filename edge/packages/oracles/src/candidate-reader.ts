import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CaptureFailed } from "./private-capture.ts";
import { observationPeriod } from "./search-observation-period.ts";

export const CandidateReader = Schema.Struct({
  scoped: Schema.Literal(true),
  temporaryObjects: Schema.Boolean,
  largeObjectCreation: Schema.Boolean,
  notification: Schema.Boolean,
});

export const attestCandidateReader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`
    WITH expected(nsp,rel,cols) AS (VALUES
      ('search','vehicle',ARRAY['vin','search_vin','source','service','make','make_aliases','year','color','known','arrival_ts','words','card']),
      ('inventory','seed',ARRAY['sha256']),
      ('inventory','reconciliation',ARRAY['revision','sha256']),
      ('inventory','crawl_publication',ARRAY['committed_at'])
    ), app AS (
      SELECT c.oid, n.nspname AS nsp, c.relname AS rel, c.relkind
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
    ), cols AS (
      SELECT app.oid, a.attnum, coalesce(a.attname=ANY(e.cols),false) AS expected
      FROM app JOIN pg_attribute a ON a.attrelid=app.oid
      LEFT JOIN expected e ON e.nsp=app.nsp AND e.rel=app.rel
      WHERE app.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped
    )
    SELECT (r.rolname=${observationPeriod.readerRole} AND current_user=session_user
      AND current_setting('transaction_read_only')='on' AND NOT r.rolsuper AND NOT r.rolinherit
      AND NOT r.rolcreaterole AND NOT r.rolcreatedb AND NOT r.rolreplication AND NOT r.rolbypassrls
      AND r.rolconnlimit=1 AND r.rolvaliduntil <= ${new Date(observationPeriod.expires).toISOString()}::timestamptz
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
      AND NOT has_database_privilege(current_database(),'CREATE')
      AND NOT EXISTS (SELECT FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg\\_%'
        AND n.nspname<>'information_schema' AND has_schema_privilege(n.oid,'CREATE'))
      AND (SELECT count(*) FROM cols WHERE expected)=16
      AND NOT EXISTS (SELECT FROM cols WHERE has_column_privilege(oid,attnum,'SELECT') <> expected)
      AND NOT EXISTS (SELECT FROM app WHERE relkind IN ('r','p','v','m','f')
        AND (has_table_privilege(oid,'DELETE,TRUNCATE,TRIGGER') OR has_any_column_privilege(oid,'INSERT,UPDATE,REFERENCES')))
      AND NOT EXISTS (SELECT FROM app WHERE CASE WHEN relkind='S' THEN has_sequence_privilege(oid,'USAGE,SELECT,UPDATE') ELSE false END)
      AND NOT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE p.prosecdef AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname<>'information_schema'
          AND has_schema_privilege(n.oid,'USAGE') AND has_function_privilege(p.oid,'EXECUTE'))
    ) AS scoped, has_database_privilege(current_database(),'TEMPORARY') AS "temporaryObjects",
    has_function_privilege('pg_catalog.lo_create(oid)','EXECUTE') AS "largeObjectCreation",
    has_function_privilege('pg_catalog.pg_notify(text,text)','EXECUTE') AS notification
    FROM pg_roles r WHERE r.rolname=current_user`;

  const [reader] = yield* Schema.decodeUnknownEffect(Schema.Tuple([CandidateReader]))(rows).pipe(
    Effect.mapError(
      () =>
        new CaptureFailed({
          message:
            "Candidate login has unexpected identity, grants or effective PUBLIC privileges. Inspect the project reader grant before replay.",
        }),
    ),
  );

  return reader;
});
