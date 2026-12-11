import { operationRow } from "./checkout-fence.ts";
import { Schema } from "effect";
import { failed } from "../auth-transfer/snapshot.ts";
import type { AuthSqlite } from "../auth-transfer/sqlite.ts";
import { receipt } from "../alert-transfer/layout.ts";
import { billingReceipt, readOperations, type BillingCapture } from "./capture.ts";
import { operationValues } from "./history.ts";

interface Change {
  readonly ordinal: number;
  readonly prior: string | null;
  readonly subsequent: string | null;
}

const Marker = Schema.Struct({
  generation: Schema.String,
  watermark: Schema.Natural,
  receipt: Schema.String,
});

// Stage journal changes before replaying users. Recreating an account with the
// same ID in one recovery batch may cascade its old operation in SQLite.
export function prepareBillingReplay(
  db: AuthSqlite,
  capture: BillingCapture,
  history: readonly Change[],
  final: readonly string[],
  withAdmission = false,
) {
  if (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name='billing_operation'")
      .get()
  )
    throw failed(
      "Unreviewed billing trigger in the recovery image. Inspect its effects before replay.",
    );
  db.exec(
    "CREATE TABLE IF NOT EXISTS jyi_billing_replay(singleton INTEGER PRIMARY KEY CHECK(singleton=1),generation TEXT NOT NULL,watermark INTEGER NOT NULL,receipt TEXT NOT NULL)",
  );

  const [marker] = Schema.decodeUnknownSync(Schema.Array(Marker))(
    db
      .prepare("SELECT generation,watermark,receipt FROM jyi_billing_replay WHERE singleton=1")
      .all(),
  );

  const source = billingReceipt(capture);
  const current = readOperations(db);
  const watermark = history.at(-1)?.ordinal ?? 0;

  if (
    (marker && (marker.generation !== source.generation || marker.watermark > watermark)) ||
    receipt("billing_operation", current).sha256 !== (marker?.receipt ?? source.table.sha256)
  )
    throw failed("Billing recovery rows or replay marker diverged. Preserve both fenced copies.");
  const pending = history.filter((entry) => entry.ordinal > (marker?.watermark ?? 0));
  const staged = new Map(current.map((row) => [operationRow(row)[0], row]));
  const removed = new Set<string>();

  for (const entry of pending) {
    if (entry.prior === null && entry.subsequent === null)
      throw failed("Billing journal entry has no row images.");

    if (entry.prior !== null) {
      const [id] = operationValues(entry.prior);

      if (staged.get(id) !== entry.prior)
        throw failed("Billing journal prior image differs from the recovery image.");
      staged.delete(id);

      if (entry.subsequent === null || operationValues(entry.subsequent)[0] !== id) removed.add(id);
    }

    if (entry.subsequent !== null) {
      const [id] = operationValues(entry.subsequent);

      if (staged.has(id)) throw failed("Billing journal would overwrite a different operation.");
      staged.set(id, entry.subsequent);
    }
  }

  if (staged.size !== final.length || final.some((row) => staged.get(operationRow(row)[0]) !== row))
    throw failed("Billing journal does not reproduce the fenced Postgres rows.");

  // Remove journaled tombstones before the account replay checks incoming FKs.
  // Reinsert a later operation for a recreated account only after its owner exists.
  if (
    db
      .prepare(
        `SELECT 1 FROM sqlite_schema s JOIN pragma_foreign_key_list(s.name) f WHERE s.type='table' AND f."table"='billing_operation' AND NOT (?=1 AND s.name='polar_admission_checkout' AND f."from"='user_id' AND f."to"='user_id' AND f.on_delete='CASCADE') LIMIT 1`,
      )
      .get(Number(withAdmission))
  )
    throw failed(
      "An unreviewed table depends on a billing operation. Coordinate its recovery before replay.",
    );

  for (const id of removed) db.prepare("DELETE FROM billing_operation WHERE user_id=?").run(id);

  return () => {
    const afterAuth = readOperations(db);
    const remaining = new Map(staged);

    for (const old of afterAuth) {
      const [id] = operationRow(old);

      if (remaining.get(id) === old) remaining.delete(id);
      else db.prepare("DELETE FROM billing_operation WHERE user_id=?").run(id);
    }

    for (const row of remaining.values())
      db.prepare(
        "INSERT INTO billing_operation(user_id,state,token,expires_at) VALUES (?,?,?,?)",
      ).run(...operationRow(row));
    const table = receipt("billing_operation", readOperations(db));

    if (table.sha256 !== receipt("billing_operation", final).sha256)
      throw failed("Billing rollback count or digest differs after replay.");
    db.prepare(
      "INSERT INTO jyi_billing_replay VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET watermark=excluded.watermark,receipt=excluded.receipt",
    ).run(source.generation, watermark, table.sha256);

    return { generation: source.generation, applied: pending.length, watermark, table };
  };
}
