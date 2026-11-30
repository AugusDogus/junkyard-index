import { Effect, Schema } from "effect";
import { sitemapResponse } from "./inventory/sitemap-response.ts";
import { SqlClient } from "effect/sql";

const CarPath = Schema.String.check(
  Schema.isPattern(/^\/cars\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?$/u),
);

const Catalog = Schema.Tuple([
  Schema.Struct({
    paths: Schema.Array(CarPath),
    published: Schema.NullOr(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 })),
    ),
  }),
]);

export const readCarSitemap = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [catalog] = yield* Schema.decodeUnknownEffect(Catalog)(
    yield* sql`SELECT paths, last_published_at::float8 AS published FROM inventory.car_sitemap`,
  );

  return sitemapResponse(catalog.paths.map((path) => ({ path, modified: catalog.published })));
});
