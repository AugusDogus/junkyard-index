import { IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";

export const CensusSource = IngestionSource;

const key = Schema.NonEmptyString;
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const nullableText = Schema.NullOr(Schema.String);
const lat = Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 }));
const lng = Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }));

export const CensusYard = Schema.Struct({
  source: CensusSource,
  code: key,
  name: key,
  operator: nullableText,
  address: nullableText,
  city: Schema.String,
  state: Schema.String,
  postalCode: nullableText,
  lat: Schema.NullOr(lat),
  lng: Schema.NullOr(lng),
  websiteUrl: nullableText,
  phone: nullableText,
  email: nullableText,
});

export const CensusVehicle = Schema.Struct({
  source: CensusSource,
  vin: key,
  year: Schema.Int,
  make: key,
  model: key,
  sourceMake: Schema.optionalKey(nullableText),
  sourceModel: Schema.optionalKey(nullableText),
  color: nullableText,
  stockNumber: nullableText,
  imageUrl: nullableText,
  availableDate: nullableText,
  locationCode: key,
  locationName: Schema.String,
  locationCity: Schema.String,
  state: Schema.String,
  stateAbbr: Schema.String,
  lat,
  lng,
  section: nullableText,
  row: nullableText,
  space: nullableText,
  detailsUrl: nullableText,
  partsUrl: nullableText,
  pricesUrl: nullableText,
  engine: nullableText,
  trim: nullableText,
  transmission: nullableText,
});

export const CensusIdentity = Schema.Struct({
  source: CensusSource,
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  runId: key,
  closureSha256: sha,
});

export const CensusKeptVehicle = Schema.Struct({
  vin: key,
  reason: key,
});

export type CensusKeptVehicle = typeof CensusKeptVehicle.Type;

export const CensusKeptYard = Schema.Struct({
  code: key,
  vehicles: Schema.NonEmptyArray(CensusKeptVehicle),
});

export type CensusKeptYard = typeof CensusKeptYard.Type;

// Each digest covers the canonical staged part. The source adapter has already
// verified its upstream receipt bytes before deriving this manifest.
export const CensusPlan = Schema.Struct({
  ...CensusIdentity.fields,
  startedAt: natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000)),
  ordinaryClock: Schema.optionalKey(
    Schema.Struct({ commitStartedAt: natural, publishedAt: natural }),
  ),
  confirmedDropYards: Schema.optionalKey(Schema.Array(key)),
  keptYards: Schema.optionalKey(Schema.Array(CensusKeptYard)),
  engineValidated: Schema.optionalKey(Schema.Literal(true)),
  priorAccepted: natural,
  parts: Schema.NonEmptyArray(sha),
  yards: Schema.NonEmptyArray(
    Schema.Struct({ code: key, disposition: Schema.Literals(["accepted", "preserved"]) }),
  ),
  expected: Schema.Struct({
    raw: natural,
    processed: natural,
    rejected: natural,
    unique: natural,
    reportedDuplicates: Schema.optionalKey(natural),
  }),
});

export const CensusPart = Schema.Struct({
  ordinal: natural,
  reportedDuplicates: Schema.optionalKey(natural),
  yards: Schema.Array(CensusYard),
  vehicles: Schema.Array(CensusVehicle).check(Schema.isMaxLength(1000)),
  observed: Schema.Array(Schema.Struct({ vin: key, locationCode: key })),
  raw: natural,
  processed: natural,
  rejected: natural,
});

export type CensusIdentity = typeof CensusIdentity.Type;

export type CensusPlan = typeof CensusPlan.Type;

export type CensusPart = typeof CensusPart.Type;

export type CensusYard = typeof CensusYard.Type;

export type CensusVehicle = typeof CensusVehicle.Type;
