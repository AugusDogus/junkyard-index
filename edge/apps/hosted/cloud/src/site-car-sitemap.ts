import { CarCount, carSitemapPaths } from "@junkyard-index/inventory/car-catalog";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CarSitemap } from "./car-sitemap.ts";

// The Site build reads this and the Astro page inputs in one repeatable-read transaction.
export const readSiteCarSitemap = Effect.fnUntraced(function* (
  hidden: ReadonlySet<string>,
  hiddenYardKeys?: ReadonlySet<string>,
) {
  const sql = yield* SqlClient.SqlClient;

  const [clock] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ published: CarSitemap.fields.published })]),
  )(
    yield* sql`SELECT greatest(last_published_at,
      (SELECT max(committed_at) FROM inventory.crawl_publication
       WHERE source NOT IN ('upullitne','brandywine')))::float8 AS published
      FROM inventory.car_sitemap WHERE singleton`,
  );

  const counts = yield* Schema.decodeUnknownEffect(Schema.Array(CarCount))(
    yield* sql`SELECT source,location_code AS "locationCode",make,model,count(*)::int AS count FROM inventory.vehicle
      WHERE missing_since_at IS NULL GROUP BY source,location_code,make,model
      ORDER BY source COLLATE "C",location_code COLLATE "C",make COLLATE "C",model COLLATE "C"`,
  );

  return yield* Schema.decodeUnknownEffect(CarSitemap)({
    paths: carSitemapPaths(counts, hidden, hiddenYardKeys),
    published: clock.published,
  });
});
