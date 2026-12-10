import { Schema } from "effect";

const Row52StateSchema = Schema.Struct({
  id: Schema.Natural,
  name: Schema.String,
  abbreviation: Schema.String,
  countryId: Schema.Number,
});

const Row52MakeSchema = Schema.Struct({
  id: Schema.Natural,
  name: Schema.String,
});

const Row52ModelSchema = Schema.Struct({
  id: Schema.Natural,
  name: Schema.String,
  makeId: Schema.Number,
  make: Schema.optionalKey(Row52MakeSchema),
});

const Row52LocationSchema = Schema.Struct({
  id: Schema.Natural,
  accountId: Schema.String,
  name: Schema.String,
  code: Schema.String,
  address1: Schema.String,
  address2: Schema.NullOr(Schema.String),
  city: Schema.String,
  zipCode: Schema.String,
  stateId: Schema.Number,
  phone: Schema.NullOr(Schema.String),
  hours: Schema.String,
  latitude: Schema.Number,
  longitude: Schema.Number,
  isActive: Schema.Boolean,
  isVisible: Schema.Boolean,
  isParticipating: Schema.Boolean,
  webUrl: Schema.NullOr(Schema.String),
  logoUrl: Schema.NullOr(Schema.String),
  partsPricingUrl: Schema.NullOr(Schema.String),
  state: Schema.optionalKey(Row52StateSchema),
});

export const Row52Location = Schema.Struct({
  locationId: Schema.Natural,
  name: Schema.String,
  code: Schema.String,
  address1: Schema.String,
  address2: Schema.NullOr(Schema.String),
  state: Schema.String,
  stateAbbreviation: Schema.NullOr(Schema.String),
  hours: Schema.String,
  phone: Schema.NullOr(Schema.String),
  city: Schema.String,
  zipCode: Schema.String,
  latitude: Schema.Number,
  longitude: Schema.Number,
  webUrl: Schema.NullOr(Schema.String),
  logoUrl: Schema.NullOr(Schema.String),
  partsPricingUrl: Schema.NullOr(Schema.String),
  isParticipating: Schema.Boolean,
  isPublishable: Schema.Boolean,
});

const Row52ImageSchema = Schema.Struct({
  id: Schema.Natural,
  fileName: Schema.String,
  resourceUrl: Schema.String,
  vehicleId: Schema.Number,
  size1: Schema.String,
  size2: Schema.String,
  size3: Schema.String,
  size4: Schema.String,
  original: Schema.String,
  extension: Schema.String,
  caption: Schema.NullOr(Schema.String),
  sortOrder: Schema.Number,
  isActive: Schema.Boolean,
  isVisible: Schema.Boolean,
});

export const Row52Vehicle = Schema.Struct({
  id: Schema.Natural,
  vin: Schema.NullOr(Schema.String),
  modelId: Schema.NullOr(Schema.Number),
  year: Schema.Number,
  locationId: Schema.Natural,
  row: Schema.String,
  slot: Schema.NullOr(Schema.String),
  barCodeNumber: Schema.String,
  dateAdded: Schema.String,
  creationDate: Schema.String,
  lastModificationDate: Schema.String,
  isActive: Schema.Boolean,
  isVisible: Schema.Boolean,
  defaultImage: Schema.Number,
  color: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  trim: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  model: Schema.optionalKey(Schema.NullOr(Row52ModelSchema)),
  location: Schema.optionalKey(Row52LocationSchema),
  images: Schema.optionalKey(Schema.Array(Row52ImageSchema)),
});

export type Row52Location = typeof Row52Location.Type;

export type Row52Vehicle = typeof Row52Vehicle.Type;

export const Row52DirectoryPage = Schema.Struct({
  "@odata.context": Schema.String,
  "@odata.count": Schema.optionalKey(Schema.Natural),
  value: Schema.Array(Row52Location).check(Schema.isMaxLength(100)),
});

export const Row52VehiclePage = Schema.Struct({
  "@odata.context": Schema.String,
  "@odata.count": Schema.optionalKey(Schema.Natural),
  value: Schema.Array(Row52Vehicle).check(Schema.isMaxLength(1000)),
});
