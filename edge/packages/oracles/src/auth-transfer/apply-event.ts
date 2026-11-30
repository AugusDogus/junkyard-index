import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { columns, encoded, failed, values, type Table } from "./snapshot.ts";
import type { AuthEvent } from "./history.ts";

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

function incomingDependencies(db: Database, table: Table, id: string) {
  const references = db
    .query<
      { child: string; column: string; target: string },
      [string]
    >(`SELECT s.name AS child,f."from" AS "column",f."to" AS target
    FROM sqlite_schema s JOIN pragma_foreign_key_list(s.name) f
    WHERE s.type='table' AND f."table"=? AND s.name NOT IN ('user','account','session','verification')`)
    .all(table);

  for (const ref of references) {
    if (ref.target && ref.target !== "id")
      throw failed(
        "Unsupported external auth foreign key. Coordinate dependent replay before rollback.",
      );

    if (db.query(`SELECT 1 FROM ${quote(ref.child)} WHERE ${quote(ref.column)}=? LIMIT 1`).get(id))
      throw failed(
        "An auth deletion would cascade into another transfer. Reconcile dependent records before rollback.",
      );
  }
}

export function applyEvent(db: Database, event: AuthEvent, cascades: Set<string>) {
  const { table, prior, subsequent } = event;
  const original = prior ?? subsequent;

  if (original === null) throw failed("Auth history contains an empty event.");
  const [id] = values(table, original);

  if (!Schema.is(Schema.String)(id)) throw failed("Auth journal row lacks a primary key.");

  const current =
    db
      .query<{ row: string }, [string]>(
        `SELECT ${encoded(table)} AS row FROM "${table}" WHERE id=?`,
      )
      .get(id)?.row ?? null;

  if (current !== prior) {
    // SQLite may already have applied this child's deletion through its user FK.
    if (
      current === null &&
      prior !== null &&
      subsequent === null &&
      cascades.delete(table + ":" + prior)
    )
      return;
    throw failed(`Rollback conflicts with a legacy ${table} row. Reconcile both fenced copies.`);
  }

  if (subsequent === null) {
    incomingDependencies(db, table, id);

    if (table === "user") {
      for (const child of ["account", "session"] as const) {
        const rows = db
          .query<{ row: string }, [string]>(
            `SELECT ${encoded(child)} AS row FROM "${child}" WHERE user_id=?`,
          )
          .all(id);

        for (const row of rows) cascades.add(child + ":" + row.row);
      }
    }

    db.run(`DELETE FROM "${table}" WHERE id=?`, [id]);

    return;
  }

  const fields = columns[table];
  const data = values(table, subsequent);

  if (prior === null) {
    db.run(
      `INSERT INTO "${table}" (${fields.map(quote).join(",")}) VALUES (${fields.map(() => "?").join(",")})`,
      data,
    );

    return;
  }

  db.run(`UPDATE "${table}" SET ${fields.map((name) => quote(name) + "=?").join(",")} WHERE id=?`, [
    ...data,
    id,
  ]);
}
