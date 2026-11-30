import { openSqlite } from "./sqlite.ts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { installJournal } from "./install-journal.ts";
import { lockAuthTables, readPostgres } from "./postgres.ts";
import {
  columns,
  failed,
  generation,
  kind,
  receipts,
  tables,
  values,
  type Snapshot,
  type Table,
} from "./snapshot.ts";

const insertStatement = (table: Table) => {
  const fields = columns[table];

  const params = fields.map((field, index) => {
    const parameter = "$" + (index + 1);

    if (kind(field) === "timestamp")
      return `timestamptz 'epoch' + (${parameter}::text || ' milliseconds')::interval`;

    if (kind(field) === "boolean") return `${parameter}::int::boolean`;

    return parameter;
  });

  return `INSERT INTO auth."${table}" (${fields.map((name) => `"${name}"`).join(",")}) VALUES (${params.join(",")})`;
};

export const importAuth = Effect.fnUntraced(function* (snapshot: Snapshot) {
  const sql = yield* SqlClient.SqlClient;
  const expected = generation(snapshot);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lockAuthTables("EXCLUSIVE");

      const [installed] = yield* sql<{
        existing: boolean;
      }>`SELECT to_regclass('auth_transfer.baseline') IS NOT NULL AS existing`;

      using encoder = openSqlite(":memory:");
      const before = yield* readPostgres(encoder.db);

      if (installed?.existing) {
        const [base] = yield* sql<{
          generation: string;
          changed: boolean;
        }>`SELECT generation, EXISTS(SELECT 1 FROM auth_transfer.event) AS changed FROM auth_transfer.baseline WHERE singleton`;

        if (base?.generation !== expected || base.changed || generation(before) !== expected)
          return yield* failed(
            "Auth import conflicts with a prior generation or later writes. Keep both copies fenced and reconcile.",
          );

        return { generation: expected, tables: receipts(before) };
      }

      if (tables.some((table) => before[table].length !== 0))
        return yield* failed(
          "Destination auth rows already exist without this generation. Verify and preserve the prior copy.",
        );

      for (const table of tables) {
        const insert = insertStatement(table);

        for (const row of snapshot[table]) yield* sql.unsafe(insert, values(table, row));
      }

      const after = yield* readPostgres(encoder.db);

      if (generation(after) !== expected)
        return yield* failed(
          "Postgres auth readback differs. The import transaction was rolled back.",
        );
      yield* installJournal(expected);

      return { generation: expected, tables: receipts(after) };
    }),
  );
});
