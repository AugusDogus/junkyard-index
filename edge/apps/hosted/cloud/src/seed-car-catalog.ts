import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import {
  carSitemapPaths,
  CarCount,
  makeBoard,
  MakeBoard,
} from "@junkyard-index/inventory/car-catalog";
import { CarCatalogCapture } from "@junkyard-index/inventory/car-catalog-capture";
import { catalogVisibility } from "@junkyard-index/inventory/source-visibility";
import { createHash } from "node:crypto";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

class CatalogSeedFailed extends Schema.TaggedError<CatalogSeedFailed>()("CatalogSeedFailed", {
  message: Schema.String,
}) {}

const seed = Effect.gen(function* () {
  const file = process.argv[2];
  const expected = process.argv[3];

  if (!file || !expected)
    return yield* new CatalogSeedFailed({
      message: "Pass the private catalog capture path and its SHA-256.",
    });

  const body = yield* Effect.tryPromise({
    try: () => Bun.file(file).text(),
    catch: () => new CatalogSeedFailed({ message: "Could not read the private catalog capture." }),
  });

  if (createHash("sha256").update(body).digest("hex") !== expected)
    return yield* new CatalogSeedFailed({
      message: "Catalog capture checksum mismatch. Verify the input before seeding.",
    });

  const captured = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CarCatalogCapture))(
    body,
  );

  const { hidden, latest } = catalogVisibility(
    captured.capturedAt,
    captured.publications,
    captured.ownerHidden,
  );

  const paths = carSitemapPaths(captured.counts, hidden);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.car_sitemap IN SHARE ROW EXCLUSIVE MODE`;

      const prior = yield* sql`SELECT capture_sha256 FROM inventory.car_sitemap`;

      if (prior.length && prior[0]?.capture_sha256 !== expected)
        return yield* new CatalogSeedFailed({
          message:
            "The cars sitemap already has a different publication. Bootstrap requires an empty table or a repeat of the original capture.",
        });

      // Rebuild membership from the parallel VIN roster. Its capture predates
      // the catalog snapshot, so its counts may differ without changing URLs.
      yield* sql`LOCK TABLE inventory.vehicle IN SHARE MODE`;

      const rows = yield* Schema.decodeUnknownEffect(Schema.Array(CarCount))(
        yield* sql`SELECT source, make, model, count(*)::int AS count
        FROM inventory.vehicle WHERE missing_since_at IS NULL GROUP BY source, make, model`,
      );

      const candidate = carSitemapPaths(rows, hidden);
      const candidateSet = new Set(candidate);

      if (
        !paths.length ||
        new Set(paths).size !== paths.length ||
        paths.length !== candidate.length ||
        paths.some((path) => !candidateSet.has(path))
      )
        return yield* new CatalogSeedFailed({
          message:
            "Cars sitemap membership differs between the production projection and the parallel VIN roster. Compare the source counts before publishing.",
        });

      const board = yield* Schema.decodeUnknownEffect(MakeBoard)(makeBoard(rows, hidden));
      const boardJson = JSON.stringify(board);

      yield* sql`INSERT INTO inventory.car_sitemap
        (singleton, paths, last_published_at, captured_at, projection_sequence, capture_sha256, make_board) VALUES (
      true, ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(paths)}::jsonb)), ${latest},
      ${captured.capturedAt}, ${captured.checkpoint}, ${expected}, ${boardJson}::jsonb
    ) ON CONFLICT (singleton) DO UPDATE SET make_board=EXCLUDED.make_board
      WHERE inventory.car_sitemap.make_board IS NULL`;

      const [receipt] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([
          Schema.Struct({
            matched: Schema.Boolean,
            urls: Schema.Int,
          }),
        ]),
      )(
        yield* sql`SELECT to_jsonb(paths) = ${JSON.stringify(paths)}::jsonb
           AND last_published_at IS NOT DISTINCT FROM ${latest}::bigint
           AND captured_at = ${captured.capturedAt} AND projection_sequence = ${captured.checkpoint}
           AND capture_sha256 = ${expected} AND make_board = ${boardJson}::jsonb AS matched, cardinality(paths) AS urls FROM inventory.car_sitemap`,
      );

      if (!receipt.matched)
        return yield* new CatalogSeedFailed({
          message:
            "Postgres read-back disagrees with the catalog projection. The seed transaction will roll back.",
        });

      return {
        urls: receipt.urls,
        makes: board.length,
        productionGroups: captured.counts.length,
        candidateGroups: rows.length,
        lastPublishedAt: latest,
        checkpoint: captured.checkpoint,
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

    yield* Effect.logInfo("Verified cars sitemap bootstrap", receipt);
  }),
);
