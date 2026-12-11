import { MapCoordinates } from "@junkyard-index/inventory/map-location";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const Row = Schema.Struct({
  mode: Schema.Literals(["auto", "zip"]),
  hasZip: Schema.Boolean,
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
});

export const readMapPreference = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(Row))(
    yield* sql`SELECT location_preference_mode AS mode, coalesce(location_zip_code, '') <> '' AS "hasZip",
      location_lat AS lat, location_lng AS lng FROM auth."user"
      WHERE id = ${userId} AND location_preference_mode IN ('auto', 'zip')`,
  );

  if (!row) return null;
  const origin = { lat: row.lat, lng: row.lng };

  return {
    origin: row.mode === "zip" && row.hasZip && Schema.is(MapCoordinates)(origin) ? origin : null,
  };
});
