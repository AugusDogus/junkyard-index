import { MapCoordinates } from "@junkyard-index/inventory/map-location";
import { Option, Schema } from "effect";

export const LOCATION_PREFERENCE_STORAGE_KEY = "junkyard-index:location-preference";

export const hasFiniteCoordinates = Schema.is(MapCoordinates);

const stored = Schema.Struct({
  mode: Schema.Literals(["auto", "zip"]),
  zipCode: Schema.optional(Schema.NullOr(Schema.String)),
  lat: Schema.optional(Schema.NullOr(Schema.Number)),
  lng: Schema.optional(Schema.NullOr(Schema.Number)),
});

export type StoredLocationPreference = {
  mode: "auto" | "zip";
  zipCode: string | null;
  lat: number | null;
  lng: number | null;
};

export function parseStoredLocationPreference(text: string): StoredLocationPreference | null {
  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(stored))(text);

  if (Option.isNone(parsed)) return null;
  const { mode, zipCode, lat, lng } = parsed.value;
  const digits = zipCode?.replace(/\D/g, "") ?? "";

  return {
    mode,
    zipCode: /^\d{5}$/.test(digits) ? digits : null,
    lat: lat ?? null,
    lng: lng ?? null,
  };
}

export const VisitorLocation = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      location: Schema.NullOr(MapCoordinates),
    }),
  ),
);
