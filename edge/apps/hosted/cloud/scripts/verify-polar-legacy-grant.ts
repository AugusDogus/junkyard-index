import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { grantConfig, hold, type Reservation } from "./polar-writer-scope.ts";

export const verifyLegacyGrant = Effect.fnUntraced(function* (pins: Reservation) {
  const sql = yield* SqlClient.SqlClient;

  const matches =
    yield* sql`SELECT 1 FROM billing.polar_writer w JOIN billing.polar_legacy_grant g USING(grant_id)
    WHERE w.singleton AND w.mode='legacy' AND w.environment=g.environment AND w.organization_id=g.organization_id
      AND g.environment=${pins.environment} AND g.organization_id=${pins.organizationId}
      AND g.grant_id=${pins.grant}::uuid AND g.previous_grant IS NOT DISTINCT FROM ${pins.previous}::uuid
      AND g.legacy_generation=${pins.generation} AND g.read_end=${pins.readEnd} AND g.snapshot_digest=${pins.digest}`;

  if (matches.length !== 1)
    return yield* hold(
      "No current PostgreSQL reservation matches the requested legacy writer grant.",
    );
});

if (import.meta.main) {
  const result = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const pins = yield* grantConfig;
        const url = yield* Config.Redacted("PG_ADMISSION_READ_URL");

        return yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SET TRANSACTION READ ONLY`;

              const writable = yield* sql`SELECT 1 FROM (VALUES
                ('billing.polar_writer'),('billing.polar_legacy_grant'),('billing.polar_rollback_release')
              ) t(name) WHERE has_table_privilege(current_user,t.name,'INSERT, UPDATE, DELETE, TRUNCATE')
                OR has_any_column_privilege(current_user,t.name,'INSERT, UPDATE') LIMIT 1`;

              if (writable.length)
                return yield* hold("Use a SELECT-only role for PostgreSQL grant verification.");
              yield* verifyLegacyGrant(pins);
            }),
          ),
        ).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
      }),
    ),
  );

  if (Result.isFailure(result)) {
    console.error(
      "The read-only PostgreSQL verification could not confirm the exact active grant.",
    );
    process.exitCode = 1;
  } else console.log(JSON.stringify({ verified: true }));
}
