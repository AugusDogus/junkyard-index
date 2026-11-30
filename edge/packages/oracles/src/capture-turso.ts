import { createHash } from "node:crypto";
import { Clock, Effect, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";
import { Column, tableQuery } from "./turso-table.ts";

const CatalogItem = Schema.Struct({
  type: Schema.String,
  name: Schema.String,
  table: Schema.String,
  sql: Schema.NullOr(Schema.String),
});

const decodeItem = Schema.decodeUnknownSync(Schema.fromJsonString(CatalogItem));
const decodeColumn = Schema.decodeUnknownSync(Schema.fromJsonString(Column));
const digest = Schema.decodeUnknownSync(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)));

const program = Effect.gen(function* () {
  const output = process.argv[2];

  if (!output)
    return yield* new CaptureFailed({
      message: "Pass a new private output filename for the Turso manifest.",
    });

  const read = yield* tursoReader;
  const catalog: (typeof CatalogItem.Type)[] = [];

  yield* read(
    "SELECT json_object('type',type,'name',name,'table',tbl_name,'sql',sql) FROM sqlite_schema ORDER BY type,name",
    "schema",
    (value) => {
      catalog.push(decodeItem(value));
    },
  );

  const tables = yield* Effect.forEach(
    catalog.filter((item) => item.type === "table"),
    (item) =>
      Effect.gen(function* () {
        const columns: (typeof Column.Type)[] = [];
        const tableLiteral = "'" + item.name.replaceAll("'", "''") + "'";

        yield* read(
          `SELECT json_object('name',name,'pk',pk) FROM pragma_table_info(${tableLiteral}) ORDER BY cid`,
          item.name,
          (value) => {
            columns.push(decodeColumn(value));
          },
        );

        if (columns.length === 0)
          return yield* new CaptureFailed({
            message: `Schema changed while reading ${item.name}. Restart the capture.`,
          });

        const startedAt = yield* Clock.currentTimeMillis;
        const hash = createHash("sha256");
        let count = 0;

        yield* read(tableQuery(item.name, columns), item.name, (value) => {
          hash.update(Buffer.from(digest(value), "hex"));
          count++;
        });

        const finishedAt = yield* Clock.currentTimeMillis;

        return {
          table: item.name,
          columns,
          count,
          sha256: hash.digest("hex"),
          startedAt,
          finishedAt,
        };
      }),
  );

  yield* publishCapture(output, JSON.stringify({ version: 1, catalog, tables }));
  yield* Effect.logInfo("Captured Turso table checksums", {
    tables: tables.length,
    rows: tables.reduce((sum, table) => sum + table.count, 0),
  });
});

await Effect.runPromise(program);
