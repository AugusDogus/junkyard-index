import { LandingYardInput } from "@junkyard-index/inventory/landing-page";
import { YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import type { HiddenYardRef } from "@junkyard-index/inventory/yard-freshness";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export const SiteYard = Schema.Struct({
  ...LandingYardInput.fields,
  check: YardDirectoryCapture.fields.yards.value.fields.check,
});

export const readSiteYards = Effect.fnUntraced(function* (
  hidden: readonly string[],
  hiddenYards: readonly HiddenYardRef[] = [],
) {
  const sql = yield* SqlClient.SqlClient;

  const filters = [
    sql`v.source NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(hidden)}::jsonb))`,
  ];

  for (const yard of hiddenYards) {
    filters.push(sql`NOT (v.source = ${yard.source} AND v.location_code = ${yard.code})`);
  }

  const allowed = sql.and(filters);

  return yield* Schema.decodeUnknownEffect(Schema.Array(SiteYard))(
    yield* sql`
      WITH live AS (
        SELECT v.source,v.location_code,count(*)::int AS count
        FROM inventory.vehicle v WHERE v.missing_since_at IS NULL AND ${allowed}
        GROUP BY v.source,v.location_code
      ),
      yard_pub AS (
        SELECT source,yard,max(committed_at)::bigint AS checked_at
        FROM inventory.crawl_publication
        WHERE committed_at IS NOT NULL
        GROUP BY source,yard
      ),
      source_pub AS (
        SELECT DISTINCT source FROM yard_pub
      )
      SELECT live.source,live.location_code AS code,sample.location_name AS name,
        sample.location_city AS city,sample.state_abbr AS state,sample.lat,sample.lng,
        CASE
          WHEN yp.checked_at IS NOT NULL
            OR nullif(c.context #> '{yard,check}', 'null'::jsonb) IS NOT NULL
            OR NULLIF(y.updated_at, 0) IS NOT NULL THEN
            jsonb_build_object(
              'at',
              GREATEST(
                yp.checked_at,
                NULLIF(c.context #>> '{yard,check,at}', '')::bigint,
                NULLIF(y.updated_at, 0)
              )
            )
          WHEN sp.source IS NOT NULL THEN '{"at":null}'::jsonb
        END AS check,
        live.count,sample.details_url AS "inventoryUrl",y.email,
        CASE WHEN y.code IS NOT NULL THEN jsonb_build_object('name',y.name,'city',y.city,'state',y.state,'operator',y.operator,
          'address',y.address,'postalCode',y.postal_code,'lat',y.lat,'lng',y.lng,
          'websiteUrl',y.website_url,'phone',y.phone) END AS metadata
      FROM live LEFT JOIN inventory.yard y ON (y.source,y.code)=(live.source,live.location_code)
      LEFT JOIN inventory.current_yard_context c ON (c.source,c.code)=(live.source,live.location_code)
      LEFT JOIN yard_pub yp ON (yp.source,yp.yard)=(live.source,live.location_code)
      LEFT JOIN source_pub sp ON sp.source=live.source
      CROSS JOIN LATERAL (
        SELECT v.location_name,v.location_city,v.state_abbr,v.lat,v.lng,v.details_url
        FROM inventory.vehicle v WHERE (v.source,v.location_code)=(live.source,live.location_code)
          AND v.missing_since_at IS NULL ORDER BY v.vin LIMIT 1
      ) sample
      ORDER BY sample.state_abbr COLLATE "C",sample.location_name COLLATE "C",
        live.source COLLATE "C",live.location_code COLLATE "C"`,
  );
});
