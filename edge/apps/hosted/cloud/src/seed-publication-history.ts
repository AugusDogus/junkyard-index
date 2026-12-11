import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { InventorySeedError } from "./inventory/snapshot.ts";

const Frame = Schema.Struct({
  table: Schema.Literals([
    "index_schema",
    "vehicle_departure",
    "yard_arrival_baseline",
    "vin_decode_cache",
  ]),
  row: Schema.Record(Schema.String, Schema.Json),
});

type Table = Exclude<typeof Frame.Type.table, "index_schema">;

type Row = typeof Frame.Type.row;

const bad = (message: string) => new InventorySeedError({ message });

function key(table: Table, row: Row) {
  if (table === "vehicle_departure") return JSON.stringify([row.vin, row.departed_at]);

  if (table === "yard_arrival_baseline") return JSON.stringify([row.source, row.location_code]);

  return JSON.stringify(row.pattern);
}

const program = Effect.gen(function* () {
  const path = process.argv[2],
    checksum = process.argv[3];

  if (!path || !checksum || !/^[a-f0-9]{64}$/.test(checksum))
    return yield* bad("Pass a private history capture and its SHA-256.");

  const bytes = yield* Effect.tryPromise({
    try: () => Bun.file(path).arrayBuffer(),
    catch: () => bad("Private history capture could not be read."),
  });

  if (createHash("sha256").update(new Uint8Array(bytes)).digest("hex") !== checksum)
    return yield* bad("Publication history checksum differs. Restore the verified capture.");

  const rows: Record<Table, Row[]> = {
    vehicle_departure: [],
    yard_arrival_baseline: [],
    vin_decode_cache: [],
  };

  let version: number | null = null;

  for (const line of Buffer.from(bytes).toString("utf8").trimEnd().split("\n")) {
    const frame = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Frame))(line).pipe(
      Effect.mapError(() => bad("Malformed publication history frame.")),
    );

    if (frame.table === "index_schema") {
      const marker = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ index_name: Schema.Literal("vehicles"), version: Schema.Natural }),
      )(frame.row);

      if (version !== null) return yield* bad("Duplicate production index marker.");
      version = marker.version;
    } else rows[frame.table].push(frame.row);
  }

  if (version === null) return yield* bad("Production index schema marker is missing.");
  const sql = yield* SqlClient.SqlClient;
  const indexVersion = version;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.publication_bootstrap,inventory.crawl_publication,inventory.vehicle_departure,inventory.yard_arrival_baseline,inventory.vin_decode_cache IN SHARE ROW EXCLUSIVE MODE`;
      const previous = yield* sql`SELECT sha256 FROM inventory.publication_bootstrap`;

      if (previous.length) {
        if (previous[0]?.sha256 === checksum) return { status: "already-seeded", sha256: checksum };

        return yield* bad(
          "Independent publication history already has a different bootstrap. Refusing to overwrite it.",
        );
      }

      if ((yield* sql`SELECT 1 FROM inventory.crawl_publication LIMIT 1`).length)
        return yield* bad(
          "Independent crawls have already published. Refusing to bootstrap history.",
        );

      for (const table of [
        "vehicle_departure",
        "yard_arrival_baseline",
        "vin_decode_cache",
      ] as const) {
        const relation = sql`inventory.${sql(table)}`;

        const [{ count }] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ count: Schema.Int })]),
        )(yield* sql`SELECT count(*)::int AS count FROM ${relation}`);

        if (count !== 0)
          return yield* bad(
            "History destination already contains data without a bootstrap receipt.",
          );

        for (let i = 0; i < rows[table].length; i += 1000) {
          const batch = rows[table].slice(i, i + 1000);

          const inserted =
            yield* sql`INSERT INTO ${relation} AS dest SELECT * FROM jsonb_populate_recordset(NULL::${relation},${JSON.stringify(batch)}::jsonb) RETURNING to_jsonb(dest) AS row`;

          const result = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ row: Frame.fields.row })),
          )(inserted);

          const indexed = new Map(result.map(({ row }) => [key(table, row), row]));

          if (
            indexed.size !== batch.length ||
            batch.some((row) => !isDeepStrictEqual(indexed.get(key(table, row)), row))
          )
            return yield* bad(
              `Postgres returned different values for ${table}. The bootstrap will roll back.`,
            );
        }
      }

      const baselines = rows.yard_arrival_baseline.length,
        departures = rows.vehicle_departure.length,
        patterns = rows.vin_decode_cache.length;

      yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,${checksum},${indexVersion},${baselines},${departures},${patterns})`;

      return { status: "seeded", sha256: checksum, indexVersion, baselines, departures, patterns };
    }),
  );
});

console.log(
  await Effect.runPromise(
    Effect.gen(function* () {
      const url = yield* Config.Redacted("PG_MIGRATION_URL");

      return yield* program.pipe(
        Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      );
    }),
  ),
);
