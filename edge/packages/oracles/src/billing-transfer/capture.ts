import { backupDigest } from "./frozen-file.ts";
import { checkoutFence, operationRow, Operation } from "./checkout-fence.ts";
import { Effect, Option, Redacted, Schema } from "effect";
import { failed, generation, readSqlite, safely } from "../auth-transfer/snapshot.ts";
import { openSqlite, sqlRows, type AuthSqlite } from "../auth-transfer/sqlite.ts";
import { sealTransfer, unsealTransfer } from "../auth-transfer/sealed.ts";
import { digest, receipt } from "../alert-transfer/layout.ts";
import { Column, encodedRow } from "../turso-table.ts";

const columns = ["user_id", "state", "token", "expires_at"] as const;
const encoded = encodedRow(columns.map((name) => ({ name })));

const Capture = Schema.Struct({
  version: Schema.Literal(2),
  sourceBackupSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  authGeneration: Schema.String,
  rows: Schema.Array(Schema.String),
});

export type BillingCapture = typeof Capture.Type;

export function billingReceipt(capture: BillingCapture) {
  const table = receipt("billing_operation", capture.rows);

  return {
    generation: digest(JSON.stringify([capture.sourceBackupSha256, capture.authGeneration, table])),
    sourceBackupSha256: capture.sourceBackupSha256,
    table,
  };
}

export function readOperations(db: AuthSqlite) {
  const layout = Schema.decodeUnknownSync(Schema.Array(Column))(
    db.prepare('PRAGMA table_xinfo("billing_operation")').all(),
  );

  if (
    layout.length !== columns.length ||
    layout.some((c, i) => c.name !== columns[i] || c.pk !== (i === 0 ? 1 : 0))
  )
    throw failed("Billing operation columns or primary key changed. Review the fenced catalog.");

  if (db.prepare('PRAGMA foreign_key_check("billing_operation")').get())
    throw failed("A billing operation lacks a valid account. Keep billing fenced.");

  const rows = sqlRows(
    db,
    `SELECT ${encoded} AS row FROM billing_operation ORDER BY user_id COLLATE BINARY`,
  );

  for (const row of rows) {
    if (Option.isNone(Schema.decodeUnknownOption(Schema.fromJsonString(Operation))(row)))
      throw failed(
        "Billing has a checkout hold, deletion claim, or unrecognized state. Settle open and ambiguous operations with Polar before handoff.",
      );
  }

  return rows;
}

export const captureOperations = Effect.fnUntraced(function* (path: string) {
  const before = yield* backupDigest(path);

  const { capture, ids } = yield* safely(() => {
    using source = openSqlite({ path, mode: "ro" });

    return source.db.transaction(() => ({
      capture: {
        version: 2 as const,
        sourceBackupSha256: before,
        authGeneration: generation(readSqlite(source.db)),
        rows: readOperations(source.db),
      },
      ids: sqlRows(source.db, 'SELECT id AS row FROM "user" ORDER BY id COLLATE BINARY'),
    }))();
  }, "Billing capture failed. Check the frozen backup and its account catalog.");

  if ((yield* backupDigest(path)) !== before)
    return yield* failed("The SQLite backup changed during billing capture.");
  yield* checkoutFence(capture.rows, ids, before);

  return capture;
});

export const sealBilling = (
  path: string,
  capture: BillingCapture,
  key: Redacted.Redacted<string>,
) =>
  sealTransfer(
    path,
    JSON.stringify({ capture, generation: billingReceipt(capture).generation }),
    key,
  );

export const openBilling = (path: string, key: Redacted.Redacted<string>) =>
  unsealTransfer(path, key).pipe(
    Effect.flatMap((text) =>
      safely(() => {
        const value = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ capture: Capture, generation: Schema.String })),
        )(text);

        if (billingReceipt(value.capture).generation !== value.generation)
          throw failed("Billing archive fingerprint differs. Restore the verified archive.");

        for (const row of value.capture.rows) operationRow(row);

        return value.capture;
      }, "Invalid encrypted billing capture. Restore the verified archive."),
    ),
  );
