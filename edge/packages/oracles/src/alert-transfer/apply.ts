import { Schema } from "effect";
import { failed } from "../auth-transfer/snapshot.ts";
import { sqlRows, type AuthSqlite } from "../auth-transfer/sqlite.ts";
import { columns, keys, encoded, rowValues } from "./layout.ts";
import type { AlertEvent } from "./history.ts";

export function applyAlert(db: AuthSqlite, event: AlertEvent, cascades: Set<string>) {
  const { table, prior, subsequent } = event;
  const text = prior ?? subsequent;

  if (text === null) throw failed("Empty alert journal event.");
  const names: readonly string[] = columns[table];
  const source = rowValues(table, text);
  const primary = keys(table);

  const key = primary.map((name) =>
    Schema.decodeUnknownSync(Schema.String)(source[names.indexOf(name)]),
  );

  const where = primary.map((n) => `"${n}"=?`).join(" AND ");

  const actual =
    sqlRows(db, `SELECT ${encoded(table)} AS row FROM "${table}" WHERE ${where}`, key)[0] ?? null;

  if (actual !== prior) {
    if (
      table === "search_notification_intent" &&
      actual === null &&
      prior !== null &&
      subsequent === null &&
      cascades.delete(prior)
    )
      return;
    throw failed(`Rollback conflict in ${table}. Keep the recovery image fenced.`);
  }

  if (subsequent === null) {
    if (table === "saved_search" || table === "search_alert_check") {
      const col = table === "saved_search" ? "saved_search_id" : "alert_check_id";

      for (const row of sqlRows(
        db,
        `SELECT ${encoded("search_notification_intent")} AS row FROM search_notification_intent WHERE ${col}=?`,
        key,
      ))
        cascades.add(row);
    }

    db.prepare(`DELETE FROM "${table}" WHERE ${where}`).run(...key);

    return;
  }

  const values = rowValues(table, subsequent);

  if (prior === null)
    db.prepare(
      `INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(",")}) VALUES (${names.map(() => "?").join(",")})`,
    ).run(...values);
  else
    db.prepare(
      `UPDATE "${table}" SET ${names.map((n) => `"${n}"=?`).join(",")} WHERE ${where}`,
    ).run(...values, ...key);
}
