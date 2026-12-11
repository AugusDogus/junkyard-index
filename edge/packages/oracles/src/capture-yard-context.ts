import { Effect } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { captureRows } from "./capture-rows.ts";

// Yard metadata and check timestamps share one SQLite read snapshot. Both joins
// use the physical yard key. The inventory contains no vehicle or account rows.
const query = `SELECT json_object(
  'source',r.source,'code',r.code,'name',r.name,'city',r.city,'state',r.state,
  'lat',json(printf('%!.26g',r.lat)),'lng',json(printf('%!.26g',r.lng)),'count',r.count,'inventoryUrl',r.inventory_url,
  'publishedAt',r.published_at,'departedAt',r.departed_at,
  'metadata',json(CASE WHEN y.source IS NOT NULL THEN json_object('name',y.name,'city',y.city,
    'state',y.state,'operator',y.operator,'address',y.address,'postalCode',y.postal_code,
    'lat',json(CASE WHEN y.lat IS NOT NULL THEN printf('%!.26g',y.lat) END),'lng',json(CASE WHEN y.lng IS NOT NULL THEN printf('%!.26g',y.lng) END),'websiteUrl',y.website_url,'phone',y.phone) END),
  'check',json(CASE WHEN c.source IS NOT NULL THEN json_object('at',c.last_checked_at,'lastArrivalAt',c.last_arrival_at) END))
FROM (SELECT source,location_code AS code,location_name AS name,location_city AS city,state_abbr AS state,
  lat,lng,vehicle_count AS count,inventory_url,last_published_at AS published_at,NULL AS departed_at FROM yard_inventory
  UNION ALL SELECT source,location_code,location_name,location_city,state_abbr,lat,lng,0,inventory_url,NULL,departed_at FROM departed_yard) r
LEFT JOIN yard y ON (y.source,y.code)=(r.source,r.code)
LEFT JOIN yard_check c ON (c.source,c.location_code)=(r.source,r.code)
ORDER BY r.state,r.name,r.source,r.code` as const;

console.log(
  await Effect.runPromise(
    Effect.gen(function* () {
      const output = process.argv[2];

      if (!output)
        return yield* new CaptureFailed({
          message: "Pass a new private filename for the active and dormant yard contexts.",
        });

      return yield* captureRows(output, "yard contexts", query);
    }),
  ),
);
