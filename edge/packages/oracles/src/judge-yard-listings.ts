import { PgClient } from "@effect/sql-pg";
import { Vehicle } from "@junkyard-index/inventory";
import { MakePages } from "@junkyard-index/inventory/make-pages";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { YardListing } from "@junkyard-index/inventory/yard-listing";
import { YardDirectoryCapture, yardDirectory } from "@junkyard-index/inventory/yard-directory";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { isDeepStrictEqual } from "node:util";
import { readPublicArchive } from "./public-archive.ts";
import { publicRoutes } from "./public-routes.ts";
import { CaptureFailed } from "./private-capture.ts";

const itemList = Schema.Struct({
  "@type": Schema.Literal("ItemList"),
  numberOfItems: Schema.Natural,
  itemListElement: Schema.Array(Schema.Struct({ name: Schema.String, position: Schema.Int })),
});

const graph = Schema.Tuple([Schema.Struct({ "@graph": Schema.Array(Schema.Json) })]);
const fail = (message: string) => new CaptureFailed({ message });

const judge = Effect.gen(function* () {
  const [archive, directory] = process.argv.slice(2);

  if (!archive || !directory)
    return yield* fail(
      "Pass a production public archive and the matching raw yard directory capture.",
    );

  const captured = yield* Effect.tryPromise({
    try: () => Bun.file(directory).text(),
    catch: () => fail("Could not read the private directory capture."),
  });

  const facts = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(YardDirectoryCapture))(
    captured,
  );

  const yards = new Map(yardDirectory(facts).routed.map((row) => [row.path.href, row]));
  const expected = yield* readPublicArchive(archive, "production");
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

      const [catalog] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ pages: MakePages })]),
      )(yield* sql`SELECT make_catalog->'pages' AS pages FROM inventory.car_sitemap`);

      let pages = 0,
        displayed = 0;

      for (const { path, status } of publicRoutes) {
        const route = YardDetailRoute.parse(path);

        if (!route) continue;
        const yard = yards.get(route.yard);
        const resolved = YardDetailRoute.resolve(route, catalog.pages);
        const wanted = expected.get(path);

        if (
          !yard ||
          !resolved ||
          resolved.canonical !== path ||
          !wanted?.yardVins ||
          wanted.status !== status
        )
          return yield* fail(
            "Missing canonical yard route or ordered production VIN evidence for " + path,
          );
        const [document] = yield* Schema.decodeUnknownEffect(graph)(wanted.jsonld);

        const [list] = yield* Schema.decodeUnknownEffect(Schema.Tuple([itemList]))(
          document["@graph"].filter(Schema.is(itemList)),
        );

        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ vehicle: Vehicle })),
        )(
          yield* sql`SELECT to_jsonb(v) AS vehicle FROM inventory.vehicle v WHERE source=${yard.source} AND location_code=${yard.code} AND missing_since_at IS NULL`,
        );

        const result = YardListing.page(
          rows.map((r) => r.vehicle),
          resolved.scope,
          route.page,
        );

        if (
          !result ||
          result.total !== list.numberOfItems ||
          !isDeepStrictEqual(
            result.vehicles.map((v) => v.vin),
            wanted.yardVins,
          ) ||
          !isDeepStrictEqual(
            result.vehicles.map((v, i) => ({
              position: result.firstIndex + i + 1,
              name: [v.year, v.make, v.model, v.trim].filter(Boolean).join(" "),
            })),
            list.itemListElement,
          )
        )
          return yield* fail(
            "The published count, VIN order, ItemList names or positions differ for " + path,
          );
        pages++;
        displayed += result.vehicles.length;
      }

      if (!pages) return yield* fail("The public corpus contains no yard inventory routes.");

      return { pages, displayed };
    }),
  );
});

console.log(
  await Effect.runPromise(
    Effect.gen(function* () {
      const url = yield* Config.Redacted("PG_MIGRATION_URL");

      return yield* judge.pipe(
        Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      );
    }),
  ),
);
