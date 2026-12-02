import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Archive } from "./archive.ts";
import { failed } from "../auth-transfer/snapshot.ts";

export const readScope = Effect.fnUntraced(function* (a: Archive) {
  const sql = yield* SqlClient.SqlClient;

  const result =
    yield* sql`SELECT p.environment,p.organization_id,p.receipt_digest AS polar_generation,b.generation AS billing_generation,
      to_char(p.read_start AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS read_start,
      to_char(p.read_end AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS read_end
    FROM billing.polar_generation p, billing.operation_generation b, auth_transfer.baseline u, alerts.transfer_generation a
    WHERE p.singleton AND b.singleton AND u.singleton AND a.singleton AND u.generation=${a.auth} AND a.auth_generation=u.generation AND b.auth_generation=u.generation AND b.source_backup_sha256=${a.backup}`;

  if (result.length !== 1)
    return yield* failed(
      "Webhook receipt archive does not match the installed auth, alert, checkout and Polar generation.",
    );

  return yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      environment: Schema.Literals(["production", "sandbox"]),
      organization_id: Schema.NonEmptyString,
      polar_generation: Schema.NonEmptyString,
      billing_generation: Schema.NonEmptyString,
      read_start: Schema.String,
      read_end: Schema.String,
    }),
  )(result[0]);
});
