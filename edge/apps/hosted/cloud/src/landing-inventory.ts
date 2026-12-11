import {
  LandingArrivalInput,
  landingArrivals,
  landingYards,
} from "@junkyard-index/inventory/landing-page";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SiteYard } from "./site-yards.ts";

/** Called inside the site's read-only inventory snapshot at build time. */
export const landingInventory = Effect.fnUntraced(function* (
  inputs: readonly (typeof SiteYard.Type)[],
  hidden: readonly string[],
  dates: ReadonlyMap<string, number | null>,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const allowed = sql`v.source NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(hidden)}::jsonb))`;

  const yards = landingYards(inputs);

  const row = LandingArrivalInput.mapFields(
    ({ checkedAt: _date, checkUnknown: _unknown, ...rest }) => rest,
  );

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(row))(
    yield* sql`SELECT v.year,v.make,v.model,v.source,v.location_code AS "locationCode",v.location_city AS city,
      v.state_abbr AS state,v.image_url AS "imageUrl",v.first_seen_at::float8 AS "indexedAt"
      FROM inventory.vehicle v JOIN inventory.yard_arrival_baseline b USING(source,location_code)
      WHERE v.missing_since_at IS NULL AND v.first_seen_at>b.established_at AND ${allowed}
      ORDER BY v.first_seen_at DESC,v.vin LIMIT 500`,
  );

  const checks = new Map(inputs.map((y) => [y.source + ":" + y.code, y.check]));

  const arrivals = rows.map((row) => {
    const check = checks.get(row.source + ":" + row.locationCode);

    return {
      ...row,
      checkedAt: check ? check.at : (dates.get(row.source) ?? null),
      checkUnknown: check?.at === null,
    };
  });

  return { yards, recentVehicles: landingArrivals(arrivals, yards, now) };
});
