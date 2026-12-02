import { createHash } from "node:crypto";
import { createClient } from "@libsql/client/web";
import { Schema } from "effect";
import { dependencies, mutable } from "./alert-transfer/layout.ts";
import { tables as authTables } from "./auth-transfer/snapshot.ts";
import { openSqlite, sqlRows } from "./auth-transfer/sqlite.ts";
import { relations as polarRelations } from "./polar-transfer/model.ts";
import { Column, rowQuery, tableQuery } from "./turso-table.ts";

const tables = [
  ...authTables,
  "billing_operation",
  ...mutable,
  ...dependencies,
  "sqlite_sequence",
  ...polarRelations,
  "jyi_auth_replay",
  "jyi_alert_replay",
  "jyi_billing_replay",
  "jyi_polar_replay",
];

const decodeColumns = Schema.decodeUnknownSync(Schema.Array(Column));
const decodeRow = Schema.decodeUnknownSync(Schema.String);

const decodeDigest = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
);

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function digestRows(hashes: readonly string[]) {
  const hash = createHash("sha256");

  for (const row of hashes) hash.update(Buffer.from(row, "hex"));

  return hash.digest("hex");
}

function sqliteChecks(table: string) {
  return {
    schema: `SELECT json_array(type,name,sql) AS row FROM sqlite_schema WHERE tbl_name='${table}' ORDER BY type,name`,
    foreignKeys: `SELECT CAST(count(*) AS text) AS row FROM pragma_foreign_key_check('${table}')`,
  };
}

class RestoreVerificationFailed extends Error {}

async function verifyRestore(path: string, origin: URL, token: string | undefined) {
  const local = origin.protocol === "http:" && origin.hostname === "127.0.0.1";
  const hosted = origin.protocol === "https:" && origin.hostname.endsWith(".turso.io") && token;

  if ((!local && !hosted) || (local && token) || origin.username || origin.password)
    throw new RestoreVerificationFailed(
      "Supply a Turso HTTPS origin and read token, or a loopback fixture origin.",
    );

  using file = openSqlite({ path, mode: "ro" });

  const expected = file.db.transaction(() =>
    tables.map((table) => {
      const columns = decodeColumns(
        file.db.prepare("SELECT name,pk FROM pragma_table_xinfo(?) ORDER BY cid").all(table),
      );

      if (!columns.length)
        throw new RestoreVerificationFailed(`Recovery image is missing ${table}.`);

      const { schema, foreignKeys } = sqliteChecks(table);

      if (sqlRows(file.db, foreignKeys)[0] !== "0")
        throw new RestoreVerificationFailed(
          `Recovery image has unresolved foreign keys in ${table}.`,
        );

      const rows = sqlRows(
        file.db,
        rowQuery(table, columns, (row) => row),
      );

      return {
        table,
        columns,
        schema: digest(JSON.stringify(sqlRows(file.db, schema))),
        count: rows.length,
        sha256: digestRows(rows.map(digest)),
      };
    }),
  )();

  const url = origin.href;
  const client = createClient(token ? { url, authToken: token } : { url });

  try {
    const results = await client.batch(
      expected.flatMap(({ table, columns }) => {
        const { schema, foreignKeys } = sqliteChecks(table);
        const rows = local ? rowQuery(table, columns, (row) => row) : tableQuery(table, columns);

        return [schema, foreignKeys, rows];
      }),
      "read",
    );

    for (const [index, { table, schema, count, sha256 }] of expected.entries()) {
      const remoteSchema = results[index * 3]?.rows.map((row) => row.row);
      const remoteKeys = results[index * 3 + 1]?.rows[0]?.row;
      const remoteRows = results[index * 3 + 2]?.rows.map((row) => row.row);

      if (!remoteSchema || digest(JSON.stringify(remoteSchema)) !== schema)
        throw new RestoreVerificationFailed(`Restored schema differs for ${table}.`);

      if (remoteKeys !== "0")
        throw new RestoreVerificationFailed(
          `Restored database has unresolved foreign keys in ${table}.`,
        );

      if (
        remoteRows?.length !== count ||
        digestRows(
          remoteRows.map((row) => (local ? digest(decodeRow(row)) : decodeDigest(row))),
        ) !== sha256
      )
        throw new RestoreVerificationFailed(`Restored count or row digest differs for ${table}.`);
    }

    return {
      tables: expected.map(({ table, schema, count, sha256 }) => ({
        table,
        schema,
        count,
        sha256,
      })),
    };
  } finally {
    client.close();
  }
}

try {
  const path = process.argv[2];
  const address = process.env.ACCOUNT_RESTORE_URL;

  if (!path || !address)
    throw new RestoreVerificationFailed(
      "Supply the recovered SQLite file and ACCOUNT_RESTORE_URL.",
    );

  console.log(
    JSON.stringify(
      await verifyRestore(path, new URL(address), process.env.ACCOUNT_RESTORE_READ_TOKEN),
    ),
  );
} catch (error) {
  console.error(
    error instanceof RestoreVerificationFailed
      ? error.message
      : "Account restore readback failed. Check the recovery file and the read connection while both writers are fenced.",
  );
  process.exitCode = 1;
}
