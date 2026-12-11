import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failed } from "../auth-transfer/snapshot.ts";

export const requireUnarmedBilling = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [catalog] = yield* sql<{
    installed: boolean;
  }>`SELECT to_regclass('billing.operation_generation') IS NOT NULL AS installed`;

  if (catalog?.installed) {
    yield* sql`LOCK TABLE billing.operation_generation IN SHARE MODE`;
    const armed = yield* sql`SELECT 1 FROM billing.operation_generation WHERE singleton`;

    if (armed.length)
      return yield* failed(
        "Billing rollback is armed. Use the combined alert replay and supply its encrypted billing archive.",
      );
  }
});
