import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { BuyerAccess, HiddenYard } from "./buyer-access.ts";
import { distanceMeters } from "./search-distance.ts";

// Publication rewrites only the vehicles that changed, so after a location
// correction one yard can have vehicles at two points.
export const createYardPoints = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE search.yard_point (
    source text NOT NULL, location_code text NOT NULL, service text NOT NULL,
    lat double precision NOT NULL, lng double precision NOT NULL,
    vehicles integer NOT NULL CHECK (vehicles >= 0),
    PRIMARY KEY (source, location_code, service, lat, lng)
  )`;

  const points = (vehicles: string) => sql`SELECT source, location_code, service,
      (card #>> '{_geoloc,lat}')::float8 AS lat, (card #>> '{_geoloc,lng}')::float8 AS lng,
      count(*)::int AS vehicles
    FROM ${sql.literal(vehicles)} GROUP BY 1,2,3,4,5`;

  // Triggers keep the counts exact for every writer, including foreign key
  // cascades and Workers deployed before this table existed.
  yield* sql`CREATE FUNCTION search.count_yard_points() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'TRUNCATE' THEN
        DELETE FROM search.yard_point;
        RETURN NULL;
      END IF;
      IF TG_OP <> 'INSERT' THEN
        UPDATE search.yard_point p SET vehicles = p.vehicles - r.vehicles
          FROM (${points("removed")}) r
          WHERE (p.source, p.location_code, p.service, p.lat, p.lng)
            = (r.source, r.location_code, r.service, r.lat, r.lng);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        INSERT INTO search.yard_point AS p ${points("added")}
          ON CONFLICT (source, location_code, service, lat, lng)
          DO UPDATE SET vehicles = p.vehicles + excluded.vehicles;
      END IF;
      RETURN NULL;
    END $$`;

  // Creating the first trigger blocks writers until this transaction commits,
  // so the backfill below counts exactly the rows the triggers have not seen.
  yield* sql`CREATE TRIGGER yard_points_inserted AFTER INSERT ON search.vehicle
    REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION search.count_yard_points()`;
  yield* sql`CREATE TRIGGER yard_points_updated AFTER UPDATE ON search.vehicle
    REFERENCING OLD TABLE AS removed NEW TABLE AS added
    FOR EACH STATEMENT EXECUTE FUNCTION search.count_yard_points()`;
  yield* sql`CREATE TRIGGER yard_points_deleted AFTER DELETE ON search.vehicle
    REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION search.count_yard_points()`;
  yield* sql`CREATE TRIGGER yard_points_truncated AFTER TRUNCATE ON search.vehicle
    FOR EACH STATEMENT EXECUTE FUNCTION search.count_yard_points()`;

  yield* sql`INSERT INTO search.yard_point ${points("search.vehicle")}`;
  yield* sql`ANALYZE search.yard_point`;
});

/** Visible yard points within `radius` meters, or every one when it is null. */
export function nearbyYards(
  sql: SqlClient.SqlClient,
  origin: { readonly lat: number; readonly lng: number },
  radius: number | null,
  hiddenSources: BuyerAccess["hiddenSources"],
  hiddenYards: readonly HiddenYard[] = [],
) {
  const filters = [];

  if (hiddenSources.length) filters.push(sql`source NOT IN ${sql.in(hiddenSources)}`);

  for (const yard of hiddenYards)
    filters.push(sql`NOT (source = ${yard.source} AND location_code = ${yard.code})`);

  const visible = filters.length ? sql`AND ${sql.and(filters)}` : sql``;
  const point = { lat: sql`lat`, lng: sql`lng` };

  return sql`SELECT * FROM (
    SELECT source AS near_source, location_code AS near_code, service AS near_service,
      lat AS near_lat, lng AS near_lng, vehicles, ${distanceMeters(sql, origin, point)} AS meters,
      min(lat) OVER yard = max(lat) OVER yard AND min(lng) OVER yard = max(lng) OVER yard AS one_point
    FROM search.yard_point WHERE vehicles > 0 ${visible}
    WINDOW yard AS (PARTITION BY source, location_code)
  ) points ${radius === null ? sql`` : sql`WHERE meters <= ${radius}`}`;
}

/** Matches a search.vehicle row to its nearbyYards row, reading the card only for a split yard. */
export const atNearbyYard = (sql: SqlClient.SqlClient) =>
  sql`source = near_source AND location_code = near_code AND service = near_service
    AND (one_point OR ((card #>> '{_geoloc,lat}')::float8 = near_lat
      AND (card #>> '{_geoloc,lng}')::float8 = near_lng))`;

const NearbyYardPair = Schema.Struct({
  source: Schema.String,
  location_code: Schema.String,
});

/**
 * Distinct visible (source, location_code) pairs with a yard point inside the
 * radius. Read in one small scan of search.yard_point so the main search query
 * can pin the matching yards as a literal predicate for a BitmapOr on
 * newest_yard, instead of trusting the geo GiST index to narrow the wide table.
 */
export function nearbyYardPairs(
  origin: { readonly lat: number; readonly lng: number },
  meters: number,
  hiddenSources: BuyerAccess["hiddenSources"],
  hiddenYards: readonly HiddenYard[] = [],
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const filters = [sql`vehicles > 0`];

    if (hiddenSources.length) filters.push(sql`source NOT IN ${sql.in(hiddenSources)}`);

    for (const yard of hiddenYards)
      filters.push(sql`NOT (source = ${yard.source} AND location_code = ${yard.code})`);

    const point = { lat: sql`lat`, lng: sql`lng` };
    filters.push(sql`${distanceMeters(sql, origin, point)} <= ${meters}`);

    const rows = yield* sql`SELECT source, location_code
      FROM search.yard_point
      WHERE ${sql.and(filters)}
      GROUP BY source, location_code`;

    return yield* Schema.decodeUnknownEffect(Schema.Array(NearbyYardPair))(rows);
  });
}

/**
 * Composite IN predicate for the pairs returned by nearbyYardPairs. Pin them as
 * literals so Postgres can combine a BitmapOr on newest_yard with a BitmapAnd on
 * the keyword GIN index, rather than scanning the wide geo GiST index.
 */
export function yardPairClause(
  sql: SqlClient.SqlClient,
  pairs: readonly { readonly source: string; readonly location_code: string }[],
) {
  return sql`(source, location_code) IN (${sql.join(
    ",",
    false,
  )(pairs.map((pair) => sql`(${pair.source}, ${pair.location_code})`))})`;
}
