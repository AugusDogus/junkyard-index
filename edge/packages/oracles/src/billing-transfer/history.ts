import { backupDigest } from "./frozen-file.ts";
import { checkoutFence, operationRow } from "./checkout-fence.ts";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failed } from "../auth-transfer/snapshot.ts";
import { billingReceipt, type BillingCapture } from "./capture.ts";
import { operationProjection, pgOperations } from "./database.ts";

const Entry = Schema.Struct({
  ordinal: Schema.Natural,
  prior: Schema.NullOr(Schema.String),
  subsequent: Schema.NullOr(Schema.String),
});

const Identity = Schema.Tuple([
  Schema.NonEmptyString,
  Schema.String,
  Schema.NullOr(Schema.String),
  Schema.Int,
]);

export const operationValues = Schema.decodeUnknownSync(Schema.fromJsonString(Identity));

export const billingHistory = Effect.fnUntraced(function* (capture: BillingCapture) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`LOCK TABLE billing.operation_generation,billing.billing_operation,billing.operation_event IN SHARE MODE`;

  const [base] = yield* sql<{
    generation: string;
    auth_generation: string;
    source_backup_sha256: string;
  }>`SELECT generation,auth_generation,source_backup_sha256 FROM billing.operation_generation AS b WHERE singleton AND EXISTS (SELECT 1 FROM auth_transfer.baseline a WHERE a.singleton AND a.generation=b.auth_generation)`;

  const source = billingReceipt(capture);

  if (
    base?.generation !== source.generation ||
    base.source_backup_sha256 !== capture.sourceBackupSha256 ||
    base.auth_generation !== capture.authGeneration
  )
    return yield* failed(
      "Candidate billing generation or account baseline differs from the archive.",
    );

  const image = (field: "prior" | "subsequent") =>
    `CASE WHEN e.${field} IS NOT NULL THEN (SELECT ${operationProjection} FROM jsonb_populate_record(NULL::billing.billing_operation,e.${field}) r) END AS ${field}`;

  const raw = yield* sql.unsafe(
    `SELECT ordinal::double precision AS ordinal,${image("prior")},${image("subsequent")} FROM billing.operation_event e ORDER BY ordinal`,
  );

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Entry))(raw);

  const history = rows.map(({ ordinal, prior, subsequent }) => ({
    ordinal,
    prior: prior === null ? null : JSON.stringify(operationValues(prior)),
    subsequent: subsequent === null ? null : JSON.stringify(operationValues(subsequent)),
  }));

  const final = yield* pgOperations;

  if (final.some((row) => operationRow(row)[1] === "checkout_open")) {
    const roster = yield* Config.NonEmptyString("BILLING_ROLLBACK_ROSTER");
    const owners = yield* sql<{ id: string }>`SELECT id FROM auth."user" ORDER BY id COLLATE "C"`;
    yield* checkoutFence(
      final,
      owners.map(({ id }) => id),
      yield* backupDigest(roster),
    );
  }

  return { history, final };
});
