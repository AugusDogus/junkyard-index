import {
  LandingArrivalInput,
  LandingYardInput,
  landingArrivals,
  landingYards,
} from "@junkyard-index/inventory/landing-page";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readHiddenSources } from "./search-visibility.ts";

/** Called inside the site's read-only inventory snapshot at build time. */
export const landingInventory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const hidden = [...new Set([...(yield* readHiddenSources(now)), "upullitne", "brandywine"])];
  const allowed = sql`v.source NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(hidden)}::jsonb))`;

  const inputs = yield* Schema.decodeUnknownEffect(Schema.Array(LandingYardInput))(
    yield* sql`
      WITH live AS (
        SELECT v.source,v.location_code,count(*)::int AS count
        FROM inventory.vehicle v WHERE v.missing_since_at IS NULL AND ${allowed}
        GROUP BY v.source,v.location_code
      )
      SELECT live.source,live.location_code AS code,sample.location_name AS name,
        sample.location_city AS city,sample.state_abbr AS state,sample.lat,sample.lng,
        live.count,sample.details_url AS "inventoryUrl",y.email,
        CASE WHEN y.code IS NOT NULL THEN jsonb_build_object('name',y.name,'city',y.city,'state',y.state,'operator',y.operator,
          'address',y.address,'postalCode',y.postal_code,'lat',y.lat,'lng',y.lng,
          'websiteUrl',y.website_url,'phone',y.phone) END AS metadata
      FROM live LEFT JOIN inventory.yard y ON (y.source,y.code)=(live.source,live.location_code)
      CROSS JOIN LATERAL (
        SELECT v.location_name,v.location_city,v.state_abbr,v.lat,v.lng,v.details_url
        FROM inventory.vehicle v WHERE (v.source,v.location_code)=(live.source,live.location_code)
          AND v.missing_since_at IS NULL ORDER BY v.vin LIMIT 1
      ) sample
      ORDER BY sample.state_abbr COLLATE "C",sample.location_name COLLATE "C",
        live.source COLLATE "C",live.location_code COLLATE "C"`,
  );

  const yards = landingYards(inputs);

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(LandingArrivalInput))(
    yield* sql`
      WITH source_dates AS (
        SELECT source, max(at)::float8 AS at FROM (
          SELECT entry->>'source' AS source,(entry->>'publishedAt')::bigint AS at
          FROM inventory.search_visibility s CROSS JOIN jsonb_array_elements(s.publications) entry
          UNION ALL SELECT source,committed_at FROM inventory.crawl_publication
        ) dates GROUP BY source
      ),
      newest AS (
        SELECT v.vin,v.year,v.make,v.model,v.source,v.location_code,v.location_city,
          v.state_abbr,v.image_url,v.first_seen_at
        FROM inventory.vehicle v JOIN inventory.yard_arrival_baseline b USING(source,location_code)
        WHERE v.missing_since_at IS NULL AND v.first_seen_at>b.established_at AND ${allowed}
        ORDER BY v.first_seen_at DESC,v.vin LIMIT 500
      )
      SELECT n.year,n.make,n.model,n.source,n.location_code AS "locationCode",n.location_city AS city,
        n.state_abbr AS state,n.image_url AS "imageUrl",n.first_seen_at::float8 AS "indexedAt",
        CASE WHEN c.context #> '{yard,check}' IS DISTINCT FROM 'null'::jsonb AND c.context IS NOT NULL
          THEN (c.context #>> '{yard,check,at}')::float8 ELSE d.at END AS "checkedAt",
        coalesce((c.context->>'checkUnknown')::boolean,false) AS "checkUnknown"
      FROM newest n LEFT JOIN inventory.yard_page_context c
        ON (c.source,c.code)=(n.source,n.location_code)
      LEFT JOIN source_dates d ON d.source=n.source ORDER BY n.first_seen_at DESC,n.vin`,
  );

  return { yards, recentVehicles: landingArrivals(rows, yards, now) };
});
