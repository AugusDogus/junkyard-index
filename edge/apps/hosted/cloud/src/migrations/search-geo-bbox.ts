import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const indexSearchGeoCoords = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE INDEX IF NOT EXISTS search_vehicle_geo_coords ON search.vehicle (
    ((card #>> '{_geoloc,lat}')::float8),
    ((card #>> '{_geoloc,lng}')::float8)
  ) WHERE (card #>> '{_geoloc,lat}') IS NOT NULL AND (card #>> '{_geoloc,lng}') IS NOT NULL`;

  yield* sql`ANALYZE search.vehicle`;
});
