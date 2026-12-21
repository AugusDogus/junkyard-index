import { Schema } from "effect";

export const PublicYardMakeCount = Schema.Struct({
  make: Schema.NonEmptyString,
  count: Schema.Number,
});

export type PublicYardMakeCount = typeof PublicYardMakeCount.Type;

const PublicYardInfo = Schema.Struct({
  slug: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  address: Schema.NullOr(Schema.String),
  city: Schema.NonEmptyString,
  state: Schema.NonEmptyString,
  postalCode: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
  hours: Schema.NullOr(Schema.String),
  service: Schema.NullOr(Schema.String),
  mapsUrl: Schema.NonEmptyString,
  appleMapsUrl: Schema.NonEmptyString,
  vehicleCount: Schema.Number,
  photoCount: Schema.Number,
  topMakes: Schema.Array(PublicYardMakeCount),
  updatedAt: Schema.NullOr(Schema.Number),
  jyiUrl: Schema.NonEmptyString,
});

type PublicYardInfo = typeof PublicYardInfo.Type;

export const PublicYardVehicle = Schema.Struct({
  vin: Schema.NonEmptyString,
  year: Schema.Number,
  make: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  stockNumber: Schema.NullOr(Schema.String),
  photoUrl: Schema.NullOr(Schema.String),
  photoFallbackUrl: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  row: Schema.NullOr(Schema.String),
  space: Schema.NullOr(Schema.String),
  addedAt: Schema.Number,
  detailsUrl: Schema.NullOr(Schema.String),
});

export type PublicYardVehicle = typeof PublicYardVehicle.Type;

const PublicYardFeedMeta = Schema.Struct({
  matchedCount: Schema.Number,
  limit: Schema.Number,
  query: Schema.NullOr(Schema.String),
  make: Schema.NullOr(Schema.String),
  year: Schema.NullOr(Schema.Number),
  photosOnly: Schema.Boolean,
  sort: Schema.Literals(["newest", "year_desc", "year_asc"]),
  generatedAt: Schema.NonEmptyString,
});

type PublicYardFeedMeta = typeof PublicYardFeedMeta.Type;

export const PublicYardFeed = Schema.Struct({
  yard: PublicYardInfo,
  vehicles: Schema.Array(PublicYardVehicle),
  meta: PublicYardFeedMeta,
});

export type PublicYardFeed = typeof PublicYardFeed.Type;
