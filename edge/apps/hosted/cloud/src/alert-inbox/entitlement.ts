import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const receipt = Schema.Array(
  Schema.Struct({
    tier: Schema.Literals(["free", "lite", "full"]),
    digest: Schema.String,
    asOf: Schema.String,
  }),
);

// The shadow inbox uses the project's frozen paid-account census. The auth transfer
// installs its baseline separately from the Worker migrations.
export const readInboxEntitlement = Effect.fnUntraced(function* (user: string, at: string) {
  const sql = yield* SqlClient.SqlClient;
  const installed = yield* sql`SELECT 1 WHERE to_regclass('auth_transfer.baseline') IS NOT NULL`;

  if (!installed.length) return null;

  const rows = yield* Schema.decodeUnknownEffect(receipt)(
    yield* sql`SELECT c.tier, p.receipt_digest AS digest,
      to_char(greatest(p.read_end,c.state_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "asOf"
      FROM billing.polar_customer c CROSS JOIN billing.polar_generation p
      JOIN billing.polar_admission_base b ON b.singleton AND p.environment=b.environment
        AND p.organization_id=b.organization_id AND p.receipt_digest=b.polar_generation
      JOIN billing.operation_generation o ON o.singleton AND o.generation=b.billing_generation
        AND o.auth_generation=b.auth_generation AND o.source_backup_sha256=b.source_backup_sha256
      JOIN alerts.transfer_generation a ON a.singleton AND a.auth_generation=b.auth_generation
      JOIN auth_transfer.baseline u ON u.singleton AND u.generation=b.auth_generation
      WHERE c.user_id=${user} AND p.singleton AND p.environment='production'
        AND greatest(p.read_end,c.state_at) <= ${at}::timestamptz`,
  );

  return rows[0] ?? null;
});
