import { Schema } from "effect";
import type { SqlClient } from "effect/sql";

export const SearchRadius = Schema.Struct({
  lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  lng: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  meters: Schema.Int.check(Schema.isGreaterThan(0)),
});

export function distanceMeters(
  sql: SqlClient.SqlClient,
  origin: { readonly lat: number; readonly lng: number },
) {
  return sql`6371008.8 * acos(least(1.0, greatest(-1.0,
          sin(radians(${origin.lat}::float8))*sin(radians((card #>> '{_geoloc,lat}')::float8)) +
          cos(radians(${origin.lat}::float8))*cos(radians((card #>> '{_geoloc,lat}')::float8)) *
          cos(radians((card #>> '{_geoloc,lng}')::float8 - ${origin.lng}::float8))
        )))`;
}
