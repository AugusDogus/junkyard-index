import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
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

  const modified =
    catalog.published === null
      ? ""
      : `<lastmod>${new Date(catalog.published).toISOString()}</lastmod>\n`;

  const entries = catalog.paths.map(
    (path) => `<url>\n<loc>https://junkyardindex.com${path}</loc>\n${modified}</url>\n`,
  );

  return HttpServerResponse.text(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("")}</urlset>\n`,
    {
      contentType: "application/xml",
      headers: { "cache-control": "private, no-store" },
    },
  );
});
