import { checkoutFence, operationRow } from "./checkout-fence.ts";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failed, generation } from "../auth-transfer/snapshot.ts";
import { openSqlite } from "../auth-transfer/sqlite.ts";
import { readPostgres } from "../auth-transfer/postgres.ts";
import { billingReceipt, type BillingCapture } from "./capture.ts";

export const operationProjection =
  "json_build_array(r.user_id,r.state,r.token,(extract(epoch FROM r.expires_at)*1000)::bigint)::text";

export const pgOperations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql.unsafe<{ row: string }>(
    `SELECT ${operationProjection} AS row FROM billing.billing_operation r ORDER BY user_id COLLATE "C"`,
  );

  const result: string[] = [];

  for (const { row } of rows) {
    const parsed = yield* Effect.try({
      try: () => operationRow(row),
      catch: () =>
        failed(
          "Candidate has unsettled billing operations. Reconcile checkout and deletion claims before transfer.",
        ),
    });

    result.push(JSON.stringify(parsed));
  }

  return result;
});

export const importOperations = Effect.fnUntraced(function* (capture: BillingCapture) {
  const sql = yield* SqlClient.SqlClient;
  const expected = billingReceipt(capture);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE auth_transfer.baseline,auth_transfer.event,auth."user",auth.account,auth.session,auth.verification,billing.operation_generation,billing.billing_operation,billing.operation_event IN EXCLUSIVE MODE`;

      const [auth] = yield* sql<{
        generation: string;
        changed: boolean;
      }>`SELECT generation, EXISTS (SELECT 1 FROM auth_transfer.event) AS changed FROM auth_transfer.baseline WHERE singleton`;

      using encoder = openSqlite(":memory:");

      if (
        auth?.generation !== capture.authGeneration ||
        auth.changed ||
        generation(yield* readPostgres(encoder.db)) !== capture.authGeneration
      )
        return yield* failed(
          "Billing capture and imported auth generation differ or an account changed after fencing.",
        );

      const [previous] = yield* sql<{
        generation: string;
        auth_generation: string;
        source_backup_sha256: string;
      }>`SELECT generation,auth_generation,source_backup_sha256 FROM billing.operation_generation WHERE singleton`;

      const [journal] = yield* sql`SELECT EXISTS(SELECT 1 FROM billing.operation_event) AS changed`;

      if (
        !Schema.is(Schema.Literal(false))(journal?.changed) ||
        (previous &&
          (previous.generation !== expected.generation ||
            previous.source_backup_sha256 !== capture.sourceBackupSha256 ||
            previous.auth_generation !== capture.authGeneration))
      )
        return yield* failed(
          "A different billing generation or later billing writes already exist. Preserve both fenced copies.",
        );

      const owners = yield* sql<{ id: string }>`SELECT id FROM auth."user" ORDER BY id COLLATE "C"`;
      yield* checkoutFence(
        capture.rows,
        owners.map(({ id }) => id),
        capture.sourceBackupSha256,
      );

      if (!previous) {
        if ((yield* pgOperations).length)
          return yield* failed(
            "Unmanaged candidate billing operations exist. Preserve them for reconciliation.",
          );

        for (const row of capture.rows) {
          const [user, state, token, expires] = operationRow(row);
          yield* sql`INSERT INTO billing.billing_operation(user_id,state,token,expires_at) VALUES (${user},${state},${token},timestamptz 'epoch'+(${String(expires)}::text || ' milliseconds')::interval)`;
        }
      }

      const actual = billingReceipt({ ...capture, rows: yield* pgOperations });

      if (actual.generation !== expected.generation)
        return yield* failed(
          "Billing operation readback differs from the source count or digest. Keep both writers fenced.",
        );

      if (!previous)
        yield* sql`INSERT INTO billing.operation_generation(singleton,generation,auth_generation,source_backup_sha256) VALUES(true,${actual.generation},${capture.authGeneration},${capture.sourceBackupSha256})`;

      return actual;
    }),
  );
});
