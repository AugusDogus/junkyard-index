import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { ChainCapture, ChainPages, chainPages } from "@junkyard-index/inventory/chain-directory";
import { DirectoryMetadata } from "@junkyard-index/inventory/directory-catalog";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

class ChainPublicationFailed extends Schema.TaggedError<ChainPublicationFailed>()(
  "ChainPublicationFailed",
  { message: Schema.String },
) {}

const InventoryRow = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  count: Schema.Int,
  metadata: Schema.NullOr(DirectoryMetadata),
});

const seed = Effect.gen(function* () {
  const [file, expected] = process.argv.slice(2);

  if (!file || !expected)
    return yield* new ChainPublicationFailed({
      message: "Pass the private chain capture path and its SHA-256.",
    });

  const body = yield* Effect.tryPromise({
    try: () => Bun.file(file).text(),
    catch: () =>
      new ChainPublicationFailed({ message: "Could not read the private chain capture." }),
  });

  if (createHash("sha256").update(body).digest("hex") !== expected)
    return yield* new ChainPublicationFailed({
      message: "Chain capture checksum mismatch. Verify the input before publication.",
    });
  const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ChainCapture))(body);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.directory_sitemap IN SHARE ROW EXCLUSIVE MODE`;
      yield* sql`LOCK TABLE inventory.vehicle, inventory.yard IN SHARE MODE`;

      const rows = yield* Schema.decodeUnknownEffect(Schema.Array(InventoryRow))(
        yield* sql`
      SELECT v.source,v.code,v.count,
        CASE WHEN y.code IS NOT NULL THEN jsonb_build_object('name',y.name,'city',y.city,'state',y.state,'operator',y.operator) END AS metadata
      FROM (SELECT source,location_code AS code,count(*)::int AS count FROM inventory.vehicle
        WHERE missing_since_at IS NULL GROUP BY 1,2) v LEFT JOIN inventory.yard y USING(source,code)`,
      );

      const inventory = new Map(rows.map((row) => [row.source + ":" + row.code, row]));
      const yards = [];

      for (const yard of capture.yards) {
        const key = yard.source + ":" + yard.code;
        const row = inventory.get(key);

        if (!row || row.count !== yard.count)
          return yield* new ChainPublicationFailed({
            message: `Yard ${key} has ${row?.count ?? 0} live vehicles in Postgres and ${yard.count} in the directory. Reconcile the publication.`,
          });
        inventory.delete(key);
        yards.push({ ...yard, metadata: row.metadata, count: row.count });
      }

      if (inventory.size)
        return yield* new ChainPublicationFailed({
          message: `Postgres has ${inventory.size} additional live yards. Reconcile the publication.`,
        });

      const pages = yield* Schema.decodeUnknownEffect(ChainPages)(
        chainPages(yield* Schema.decodeUnknownEffect(ChainCapture)({ ...capture, yards })),
      );

      if (!isDeepStrictEqual(pages, chainPages(capture)))
        return yield* new ChainPublicationFailed({
          message:
            "Projected chain pages differ from the production yard snapshot. Compare metadata before publishing.",
        });
      const paths = pages.map((page) => "/chains/" + page.slug).sort();
      const encoded = JSON.stringify(pages);

      const result =
        yield* sql`UPDATE inventory.directory_sitemap SET chain_pages=${encoded}::jsonb WHERE kind='chains'
      AND (SELECT jsonb_agg(e->>'path' ORDER BY e->>'path' COLLATE "C") FROM jsonb_array_elements(entries) e)=${JSON.stringify(paths)}::jsonb
      AND (chain_pages IS NULL OR chain_pages=${encoded}::jsonb)
      RETURNING jsonb_array_length(chain_pages) AS pages`;

      const [receipt] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ pages: Schema.Int })]),
      )(result).pipe(
        Effect.mapError(
          () =>
            new ChainPublicationFailed({
              message:
                "The stored chain sitemap or existing page publication differs. Review inventory and sitemap membership before retrying.",
            }),
        ),
      );

      return {
        pages: receipt.pages,
        yards: rows.length,
        memberships: pages.reduce((n, p) => n + p.yards.length, 0),
      };
    }),
  );
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* seed.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Verified chain page publication", receipt);
  }),
);
