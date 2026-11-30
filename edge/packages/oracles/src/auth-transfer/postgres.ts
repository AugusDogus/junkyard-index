import { Database } from "bun:sqlite";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { columns, encoded, kind, tables, type Table, type Snapshot } from "./snapshot.ts";

const Cells = Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Null]));
export const decodeCells = Schema.decodeUnknownSync(Cells);

// Use SQLite itself for the source oracle's json_array and %!.26g encoding.
export function encodePgRow(table: Table, cells: typeof Cells.Type, encoder: Database) {
  const select = columns[table].map((name) => {
    const type = kind(name);

    const sqliteType = { real: "REAL", text: "TEXT", boolean: "INTEGER", timestamp: "INTEGER" }[
      type
    ];

    return `CAST(? AS ${sqliteType}) AS "${name}"`;
  });

  const statement = encoder.query<{ row: string }, (string | number | null)[]>(
    `SELECT ${encoded(table)} AS row FROM (SELECT ${select.join(",")})`,
  );

  const result = statement.get(...cells);

  if (!result) throw new Error("Missing SQLite encoding result.");

  return result.row;
}

export const projection = (table: Table) =>
  `json_build_array(${columns[table]
    .map((name) => {
      const field = `r."${name}"`;

      if (kind(name) === "timestamp") return `(extract(epoch FROM ${field})*1000)::bigint`;

      if (kind(name) === "boolean") return `${field}::int`;

      return field;
    })
    .join(",")})`;

export const readPostgres = Effect.fnUntraced(function* (encoder: Database) {
  const sql = yield* SqlClient.SqlClient;

  const snapshot: Record<Table, string[]> = {
    user: [],
    account: [],
    session: [],
    verification: [],
  };

  for (const table of tables) {
    const rows = yield* sql.unsafe<{ cells: unknown }>(
      `SELECT ${projection(table)} AS cells FROM auth."${table}" AS r ORDER BY id COLLATE "C"`,
    );

    snapshot[table] = rows.map((row) => encodePgRow(table, decodeCells(row.cells), encoder));
  }

  return snapshot satisfies Snapshot;
});

export const lockAuthTables = (mode: "SHARE" | "EXCLUSIVE") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(
      `LOCK TABLE ${tables.map((table) => `auth."${table}"`).join(",")} IN ${mode} MODE`,
    );
  });
