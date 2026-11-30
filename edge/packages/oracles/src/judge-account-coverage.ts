import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  accountTables,
  Count,
  FirstScan,
  SecondTable,
  verifyAccountTables,
} from "./account-table-receipts.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

const sqliteRow = Schema.Tuple([
  Schema.String,
  Schema.String,
  Schema.String,
  Schema.NullOr(Schema.String),
]);

const rawSchema = Schema.Struct({
  catalog: Schema.Struct({
    columns: Schema.Tuple([
      Schema.Literal("type"),
      Schema.Literal("name"),
      Schema.Literal("tbl_name"),
      Schema.Literal("sql"),
    ]),
    rows: Schema.NonEmptyArray(sqliteRow),
  }),
  counts: Schema.NonEmptyArray(Count),
});

const manifestSchema = Schema.Struct({
  version: Schema.Literal(1),
  catalog: Schema.NonEmptyArray(
    Schema.Struct({
      type: Schema.String,
      name: Schema.String,
      table: Schema.String,
      sql: Schema.NullOr(Schema.String),
    }),
  ),
  tables: Schema.NonEmptyArray(SecondTable),
});

// Both independent sqlite_schema copies must match the catalog reviewed for this cutover inventory.
// A new table, column, trigger, index or dependency needs a fresh ownership review.
const reviewedCatalog = "6053af6143a1dc9ad61ad5c0db3f473a1f7e347b4a4d1ce10a432d972bb0de2c";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function catalogDigest(rows: readonly (typeof sqliteRow.Type)[]) {
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  return digest(JSON.stringify(rows.toSorted((a, b) => order(a[0], b[0]) || order(a[1], b[1]))));
}

const read = (path: string) =>
  Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () =>
      new CaptureFailed({
        message:
          "Private input could not be read. Supply the two checksum scans and the schema/count capture.",
      }),
  });

await Effect.runPromise(
  Effect.gen(function* () {
    const [catalog, initial, repeat, output] = process.argv.slice(2);

    if (!catalog || !initial || !repeat || !output)
      return yield* new CaptureFailed({
        message:
          "Pass the raw schema/count capture, original checksum scan, repeat manifest and a new private receipt filename.",
      });

    const [rawCatalog, rawInitial, rawRepeat] = yield* Effect.all([
      read(catalog),
      read(initial),
      read(repeat),
    ]);

    const invalid = () =>
      new CaptureFailed({
        message:
          "Malformed private source capture. Regenerate the original schema and table evidence.",
      });

    const [source, first, second] = yield* Effect.all([
      Schema.decodeUnknownEffect(Schema.fromJsonString(rawSchema))(rawCatalog),
      Schema.decodeUnknownEffect(Schema.fromJsonString(FirstScan))(rawInitial),
      Schema.decodeUnknownEffect(Schema.fromJsonString(manifestSchema))(rawRepeat),
    ]).pipe(Effect.mapError(invalid));

    const repeatedCatalog = second.catalog.map(
      (item) => [item.type, item.name, item.table, item.sql] as const,
    );

    if (
      catalogDigest(source.catalog.rows) !== reviewedCatalog ||
      catalogDigest(repeatedCatalog) !== reviewedCatalog
    )
      return yield* new CaptureFailed({
        message:
          "SQLite catalog differs from the reviewed account and alert dependencies. Inspect schema drift, review table ownership and regenerate the evidence.",
      });

    const receipts = yield* verifyAccountTables(source.counts, first, second.tables);
    const rows = receipts.reduce((sum, row) => sum + row.count, 0);

    const proof = {
      sourceOnly: true,
      sourceFiles: {
        schema: digest(rawCatalog),
        initial: digest(rawInitial),
        repeat: digest(rawRepeat),
      },
      reviewedCatalog,
      copies: accountTables.copies,
      dependencies: accountTables.dependencies,
      receipts,
    };

    yield* publishCapture(output, JSON.stringify(proof) + "\n");
    yield* Effect.logInfo("Verified source account and alert table receipts", {
      copyTables: accountTables.copies.length,
      dependencyTables: accountTables.dependencies.length,
      rows,
    });
  }),
);
