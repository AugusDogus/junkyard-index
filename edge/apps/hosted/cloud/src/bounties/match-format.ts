import { Schema } from "effect";
import { SNAPSHOTS } from "../yard-snapshots/objects.ts";

export const ShippingYard = Schema.Struct({
  yardName: Schema.String,
  city: Schema.String,
  stateAbbr: Schema.String,
  source: Schema.String,
  vehicleCount: Schema.Int,
  lat: Schema.NullOr(Schema.Finite),
  lng: Schema.NullOr(Schema.Finite),
  partsHref: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
});

const coordinate = Schema.NullOr(Schema.Finite);

export const MatchedCar = Schema.Struct({
  id: Schema.String,
  vin: Schema.NullOr(Schema.String),
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  location_name: Schema.String,
  location_city: Schema.String,
  state_abbr: Schema.String,
  row: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  lat: coordinate,
  lng: coordinate,
  arrival_ts: Schema.Finite,
  arrival_date: Schema.NullOr(Schema.String),
  image_url: Schema.NullOr(Schema.String),
});

export type MatchedCar = typeof MatchedCar.Type;

export const NewestCars = Schema.Struct({ count: Schema.Int, newest: Schema.Array(MatchedCar) });

/** What the board shows someone whose whereabouts it does not know. */
export type NewestCars = typeof NewestCars.Type;

/**
 * The newest cars at every place that has one, so the cars nearest to anyone can be worked out
 * without asking the database, and the yards that ship.
 */
export const MatchedPlaces = Schema.Struct({
  places: Schema.Array(Schema.Array(MatchedCar)),
  shipping: Schema.Array(ShippingYard),
});

export type MatchedPlaces = typeof MatchedPlaces.Type;

/** `places` names an object that never changes. */
const StoredMatch = Schema.Struct({
  target: Schema.String,
  ...NewestCars.fields,
  places: Schema.NonEmptyString,
});

const StoredMatches = Schema.Array(StoredMatch);

/** Apart from the yards' own format, so that a Worker which only needs this one stays small. */
export const RequestMatchFormat = {
  key: SNAPSHOTS + "matches.json",
  decode: Schema.decodeUnknownEffect(Schema.fromJsonString(StoredMatches)),
  decodePlaces: Schema.decodeUnknownEffect(Schema.fromJsonString(MatchedPlaces)),
} as const;
