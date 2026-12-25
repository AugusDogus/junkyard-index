import { MapCoordinates, SearchLocationPreference } from "@junkyard-index/inventory/map-location";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const Row = Schema.Struct({
  mode: Schema.Literals(["auto", "zip"]),
  hasZip: Schema.Boolean,
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
});

const SearchLocationRow = Schema.Struct({
  mode: Schema.Literals(["auto", "zip"]),
  zipCode: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
});

export function decodeSearchLocationRow(
  row: typeof SearchLocationRow.Type | undefined,
): typeof SearchLocationPreference.Type | null {
  if (!row) return null;

  if (row.mode === "zip") {
    const candidate = { mode: "zip" as const, zipCode: row.zipCode, lat: row.lat, lng: row.lng };

    if (Schema.is(SearchLocationPreference)(candidate)) return candidate;
  }

  return { mode: "auto", zipCode: null, lat: null, lng: null };
}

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

export const readSearchLocationPreference = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(SearchLocationRow))(
    yield* sql`SELECT location_preference_mode AS mode, location_zip_code AS "zipCode",
      location_lat AS lat, location_lng AS lng FROM auth."user"
      WHERE id = ${userId} AND location_preference_mode IN ('auto', 'zip')`,
  );

  return decodeSearchLocationRow(row);
});
