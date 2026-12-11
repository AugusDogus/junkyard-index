import type { AuthSqlite } from "./sqlite.ts";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { decodeCells, encodePgRow, projection } from "./postgres.ts";
import { tables, type Table } from "./snapshot.ts";

export interface AuthEvent {
  readonly ordinal: number;
  readonly txn: string;
  readonly table: Table;
  readonly prior: string | null;
  readonly subsequent: string | null;
}

export const history = Effect.fnUntraced(function* (encoder: AuthSqlite) {
  const sql = yield* SqlClient.SqlClient;
  const events: AuthEvent[] = [];

  for (const table of tables) {
    const project = (field: "prior" | "subsequent") => `CASE WHEN e.${field} IS NOT NULL THEN
      (SELECT ${projection(table)} FROM jsonb_populate_record(NULL::auth."${table}",e.${field}) r) END AS ${field}`;

    const rows = yield* sql.unsafe<{
      ordinal: string;
      txn: string;
      prior: unknown;
      subsequent: unknown;
    }>(
      `SELECT ordinal::text,txn,${project("prior")},${project("subsequent")} FROM auth_transfer.event e WHERE relation=$1 ORDER BY ordinal`,
      [table],
    );

    for (const row of rows)
      events.push({
        ordinal: Schema.decodeUnknownSync(Schema.Int)(Number(row.ordinal)),
        txn: row.txn,
        table,
        prior: row.prior === null ? null : encodePgRow(table, decodeCells(row.prior), encoder),
        subsequent:
          row.subsequent === null ? null : encodePgRow(table, decodeCells(row.subsequent), encoder),
      });
  }

  return events.sort((a, b) => a.ordinal - b.ordinal);
});
