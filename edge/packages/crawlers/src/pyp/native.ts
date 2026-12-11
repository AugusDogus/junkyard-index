import { Effect, Schema, SchemaGetter } from "effect";

export const PypLocation = Schema.Struct({
  LocationCode: Schema.String,
  LocationPageURL: Schema.String,
  Name: Schema.String,
  DisplayName: Schema.String,
  Address: Schema.String,
  City: Schema.String,
  State: Schema.String,
  StateAbbr: Schema.String,
  Zip: Schema.String,
  Phone: Schema.String,
  Lat: Schema.Finite,
  Lng: Schema.Finite,
  Distance: Schema.Finite,
  LegacyCode: Schema.String,
  Primo: Schema.String,
  Urls: Schema.Struct({
    Store: Schema.String,
    Interchange: Schema.String,
    Inventory: Schema.String,
    Prices: Schema.String,
    Directions: Schema.String,
    SellACar: Schema.String,
    Contact: Schema.String,
    CustomerServiceChat: Schema.NullOr(Schema.String),
    CarbuyChat: Schema.NullOr(Schema.String),
    Deals: Schema.String,
    Parts: Schema.String,
  }),
});

export type PypLocation = typeof PypLocation.Type;

const optionalLabel = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform((label) => label ?? ""),
    encode: SchemaGetter.passthroughSubtype(),
  }),
  Schema.withDecodingDefault(Effect.succeed("")),
);

const vehicle = Schema.Struct({
  YardCode: Schema.String,
  Section: optionalLabel,
  Row: optionalLabel,
  SpaceNumber: optionalLabel,
  Color: optionalLabel,
  Year: Schema.String,
  Make: Schema.String,
  Model: Schema.String,
  InYardDate: Schema.String,
  StockNumber: Schema.String,
  Vin: Schema.String,
  Photos: Schema.Array(
    Schema.Struct({
      PhotoPath: Schema.String,
      IsPrimary: Schema.Boolean,
      IsInternal: Schema.Boolean,
      InventoryPhoto: Schema.Boolean,
    }),
  ),
});

export const PypFilterResponse = Schema.Struct({
  Success: Schema.Boolean,
  Errors: Schema.Array(Schema.String),
  ResponseData: Schema.Struct({
    Request: Schema.Struct({
      YardCode: Schema.Array(Schema.String),
      Filter: Schema.String,
      PageSize: Schema.Number,
      PageNumber: Schema.Number,
      FilterDeals: Schema.Boolean,
    }),
    Vehicles: Schema.Array(vehicle),
  }),
  Messages: Schema.Array(Schema.String),
});

export type PypFilterResponse = typeof PypFilterResponse.Type;
