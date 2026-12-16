import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const receipt = Schema.Array(
  Schema.Struct({
    tier: Schema.Literals(["free", "lite", "full"]),
    digest: Schema.String,
    asOf: Schema.String,
  }),
);

const LIVE_DIGEST = "0".repeat(64);

// The shadow inbox uses the project's frozen paid-account census. In live mode,
// newly subscribed customers upserted into billing.polar_customer are also honored.
export const readInboxEntitlement = Effect.fnUntraced(function* (user: string, at: string) {
  const sql = yield* SqlClient.SqlClient;
  const installed = yield* sql`SELECT 1 WHERE to_regclass('auth_transfer.baseline') IS NOT NULL`;

  if (installed.length) {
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

    if (rows[0]) return rows[0];
  }

  const mode = yield* Config.String("ALERT_DELIVERY_MODE").pipe(Config.withDefault("capture"));

  if (mode !== "live") return null;

  const liveRows = yield* Schema.decodeUnknownEffect(receipt)(
    yield* sql`SELECT tier, ${LIVE_DIGEST}::text AS digest,
      to_char(COALESCE(state_at, ${at}::timestamptz) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "asOf"
      FROM billing.polar_customer WHERE user_id=${user}`,
  );

  return liveRows[0] ?? null;
});
