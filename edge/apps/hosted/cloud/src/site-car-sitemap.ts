import { CarCount, carSitemapPaths } from "@junkyard-index/inventory/car-catalog";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CarSitemap } from "./car-sitemap.ts";
import { readHiddenSources } from "./search-visibility.ts";

// The Site build reads this and the Astro page inputs in one repeatable-read transaction.
export const readSiteCarSitemap = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const hidden = yield* readHiddenSources(yield* Clock.currentTimeMillis);

  const [clock] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ published: CarSitemap.fields.published })]),
  )(
    yield* sql`SELECT greatest(last_published_at,
      (SELECT max(committed_at) FROM inventory.crawl_publication
       WHERE source NOT IN ('upullitne','brandywine')))::float8 AS published
      FROM inventory.car_sitemap WHERE singleton`,
  );

  const counts = yield* Schema.decodeUnknownEffect(Schema.Array(CarCount))(
    yield* sql`SELECT source,make,model,count(*)::int AS count FROM inventory.vehicle
      WHERE missing_since_at IS NULL GROUP BY source,make,model ORDER BY source COLLATE "C",make COLLATE "C",model COLLATE "C"`,
  );

  return yield* Schema.decodeUnknownEffect(CarSitemap)({
    paths: carSitemapPaths(counts, new Set(hidden)),
    published: clock.published,
  });
});
