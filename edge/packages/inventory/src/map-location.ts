import { Schema } from "effect";

export const MapCoordinates = Schema.Struct({
  lat: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  lng: Schema.Number.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
});

const ZipCode = Schema.String.check(Schema.isPattern(/^\d{5}$/));

export const SearchLocationPreference = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("auto"),
    zipCode: Schema.Null,
    lat: Schema.Null,
    lng: Schema.Null,
  }),
  Schema.Struct({
    mode: Schema.Literal("zip"),
    zipCode: ZipCode,
    lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    lng: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  }),
]);

// A saved preference overrides the browser setting. An absent preference uses
// the browser setting; a null origin inside a saved preference uses the IP location.
export const AccountMapPreference = Schema.NullOr(
  Schema.Struct({ origin: Schema.NullOr(MapCoordinates) }),
);
