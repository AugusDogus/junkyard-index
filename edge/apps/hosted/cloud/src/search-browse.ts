import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";

const links = (path: RegExp) =>
  Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      href: Schema.String.check(Schema.isPattern(path)),
    }),
  );

const browse = Schema.Struct({
  regions: links(/^\/junkyards\/[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  makes: links(/^\/cars\/[a-z0-9]+(?:-[a-z0-9]+)*$/u),
});

export const readSearchBrowse = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Both catalogs are already in production display order. Select just the
  // links in one snapshot so SSR never transfers full yard or model documents.
  const rows = yield* sql`SELECT
    (SELECT coalesce(jsonb_agg(jsonb_build_object('name',page->>'name','href','/junkyards/'||(page->>'slug')) ORDER BY ord),'[]'::jsonb)
       FROM jsonb_array_elements(d.region_pages->'regions') WITH ORDINALITY p(page,ord)) AS regions,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('name',page->>'name','href','/cars/'||(page->>'slug')) ORDER BY ord),'[]'::jsonb)
       FROM jsonb_array_elements(c.make_catalog->'pages') WITH ORDINALITY p(page,ord) WHERE ord <= 12) AS makes
    FROM inventory.directory_sitemap d CROSS JOIN inventory.car_sitemap c
    WHERE d.kind='hubs' AND jsonb_typeof(d.region_pages->'regions')='array'
      AND jsonb_typeof(c.make_catalog->'pages')='array'`;

  const [result] = yield* Schema.decodeUnknownEffect(Schema.Tuple([browse]))(rows);

  return yield* HttpServerResponse.json(result, {
    headers: { "cache-control": "private, no-store" },
  });
});
