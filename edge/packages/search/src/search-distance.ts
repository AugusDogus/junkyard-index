import { Schema } from "effect";
import type { SqlClient, Statement } from "effect/sql";

const earthRadiusMeters = 6371008.8;
const marginDegrees = 0.001;

export const SearchRadius = Schema.Struct({
  lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  lng: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  meters: Schema.Int.check(Schema.isGreaterThan(0)),
});

export interface GeoBounds {
  readonly minLat: number;
  readonly maxLat: number;
  readonly minLng: number | null;
  readonly maxLng: number | null;
}

export function computeGeoBounds(radius: {
  readonly lat: number;
  readonly lng: number;
  readonly meters: number;
}): GeoBounds {
  const angularRadius = radius.meters / earthRadiusMeters;
  const latDelta = (angularRadius * 180) / Math.PI + marginDegrees;
  const minLat = Math.max(-90, radius.lat - latDelta);
  const maxLat = Math.min(90, radius.lat + latDelta);

  if (minLat <= -89.5 || maxLat >= 89.5) return { minLat, maxLat, minLng: null, maxLng: null };

  const latRad = (radius.lat * Math.PI) / 180;
  const ratio = Math.sin(angularRadius) / Math.cos(latRad);

  if (!Number.isFinite(ratio) || ratio >= 1) return { minLat, maxLat, minLng: null, maxLng: null };

  const lngDelta = (Math.asin(ratio) * 180) / Math.PI + marginDegrees;
  const minLng = radius.lng - lngDelta;
  const maxLng = radius.lng + lngDelta;

  if (minLng < -180 || maxLng > 180) return { minLat, maxLat, minLng: null, maxLng: null };

  return { minLat, maxLat, minLng, maxLng };
}

export function radiusBoundingBox(
  sql: SqlClient.SqlClient,
  radius: { readonly lat: number; readonly lng: number; readonly meters: number },
) {
  const bounds = computeGeoBounds(radius);

  if (bounds.minLng !== null && bounds.maxLng !== null)
    return sql`(card #>> '{_geoloc,lat}') IS NOT NULL
      AND (card #>> '{_geoloc,lng}') IS NOT NULL
      AND point(((card #>> '{_geoloc,lng}')::float8), ((card #>> '{_geoloc,lat}')::float8))
        <@ box(point(${bounds.minLng}::float8, ${bounds.minLat}::float8), point(${bounds.maxLng}::float8, ${bounds.maxLat}::float8))`;

  return sql`(card #>> '{_geoloc,lat}') IS NOT NULL
    AND (card #>> '{_geoloc,lng}') IS NOT NULL
    AND (card #>> '{_geoloc,lat}')::float8 >= ${bounds.minLat}::float8
    AND (card #>> '{_geoloc,lat}')::float8 <= ${bounds.maxLat}::float8`;
}

export function distanceMeters(
  sql: SqlClient.SqlClient,
  origin: { readonly lat: number; readonly lng: number },
  point: { readonly lat: Statement.Fragment; readonly lng: Statement.Fragment } = {
    lat: sql`(card #>> '{_geoloc,lat}')::float8`,
    lng: sql`(card #>> '{_geoloc,lng}')::float8`,
  },
) {
  return sql`6371008.8 * acos(least(1.0, greatest(-1.0,
          sin(radians(${origin.lat}::float8))*sin(radians(${point.lat})) +
          cos(radians(${origin.lat}::float8))*cos(radians(${point.lat})) *
          cos(radians(${point.lng} - ${origin.lng}::float8))
        )))`;
}
