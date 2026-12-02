import { Effect, Schema, Struct } from "effect";

export class InvalidPullapartDocument extends Schema.TaggedError<InvalidPullapartDocument>()(
  "InvalidPullapartDocument",
  { document: Schema.String, reason: Schema.String },
) {}

const id = Schema.Int.check(Schema.isGreaterThan(0));
const text = Schema.String;
const nullableText = Schema.NullOr(text);
const numberOrText = Schema.Union([Schema.Number, text]);

export const PullapartMake = Schema.Struct({
  makeID: id,
  makeName: text,
  rareFind: Schema.Boolean,
  dateModified: text,
  dateCreated: text,
});

export type PullapartMake = typeof PullapartMake.Type;

export const PullapartLocation = Schema.Struct({
  locationID: id,
  locationName: text,
  cityName: text,
  stateName: text,
  zipCode: text,
  siteTypeID: Schema.Number,
  address1: text,
  address2: text,
  phone: text,
});

export type PullapartLocation = typeof PullapartLocation.Type;

// Validate the full provider record at ingress. Only public yard inputs leave this decoder.
const nativeLocation = Schema.Struct({
  ...PullapartLocation.fields,
  idNumber: Schema.Number,
  nameItem: text,
  phoneCarBuying: text,
  phoneUsedCar: nullableText,
  distanceInMiles: Schema.Number,
  taxRate: Schema.Number,
  warrantyDays: Schema.Number,
  coreDays: Schema.Number,
  allowsCashReturns: Schema.Number,
  email: text,
  passcodeForMiscItems: Schema.Union([Schema.Boolean, text]),
  retailEmail: text,
  environmentalFeeRate: Schema.Number,
  environmentalFeeCap: Schema.Number,
  locationShortName: text,
});

export const PullapartRow = Schema.Struct({
  vinID: Schema.Number,
  ticketID: id,
  lineID: id,
  locID: id,
  locName: text,
  makeID: id,
  makeName: text,
  modelID: id,
  modelName: text,
  modelYear: Schema.Int,
  row: numberOrText,
  vin: text,
  dateYardOn: nullableText,
  vinDecodedId: Schema.NullOr(Schema.Number),
  extendedInfo: Schema.Json,
});

export type PullapartRow = typeof PullapartRow.Type;

const optionalText = Schema.optionalKey(nullableText);
const optionalNumber = Schema.optionalKey(Schema.NullOr(numberOrText));

export const PullapartDetail = Schema.Struct({
  trim: optionalText,
  driveType: optionalText,
  fuelType: optionalText,
  engineBlock: optionalText,
  engineCylinders: optionalNumber,
  engineSize: optionalNumber,
  engineAspiration: optionalText,
  transType: optionalText,
  transSpeeds: optionalNumber,
  style: optionalText,
  color: optionalText,
});

export type PullapartDetail = typeof PullapartDetail.Type;

const group = Schema.Struct({
  locationID: id,
  exact: Schema.Array(PullapartRow),
  other: Schema.Array(PullapartRow),
  inventory: Schema.Json,
});

const image = Schema.Struct({ webPath: text, filePath: text });

const coordinate = Schema.String.check(Schema.isPattern(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/));

const places = Schema.Struct({
  places: Schema.Array(
    Schema.Struct({
      latitude: coordinate,
      longitude: coordinate,
      "place name": text,
      state: text,
      "state abbreviation": text,
    }),
  ),
});

export const PullapartGeo = Schema.Struct({
  lat: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  lng: Schema.Number.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
});

export type PullapartGeo = typeof PullapartGeo.Type;

function decoder<S extends Schema.Constraint>(document: string, schema: S) {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

  return (body: string) =>
    decode(body).pipe(
      Effect.mapError(
        () =>
          new InvalidPullapartDocument({
            document,
            reason: "Invalid JSON or unexpected provider fields",
          }),
      ),
    );
}

const error = (document: string, reason: string) =>
  Effect.fail(new InvalidPullapartDocument({ document, reason }));

const locations = decoder("locations", Schema.Array(nativeLocation));
const makes = decoder("makes", Schema.Array(PullapartMake));
const search = decoder("search", Schema.Array(group));

const detail = decoder(
  "detail",
  Schema.Struct({
    ...PullapartDetail.fields,
    error: Schema.optionalKey(Schema.Null),
  }),
);

const photo = decoder("image", image);
const geocode = decoder("geo", places);

const publicLocationFields = Struct.keys(PullapartLocation.fields);

export const decodeLocations = (body: string) =>
  locations(body).pipe(
    Effect.flatMap((rows) => {
      const unique = new Set(rows.map((row) => row.locationID));

      if (!rows.length || unique.size !== rows.length)
        return error("locations", "Empty or duplicated publishing yard directory");

      return Effect.succeed(
        rows
          .map((row) => Struct.pick(row, publicLocationFields))
          .sort((a, b) => a.locationID - b.locationID),
      );
    }),
  );

export const decodeMakes = (body: string) =>
  makes(body).pipe(
    Effect.flatMap((rows) =>
      new Set(rows.map((r) => r.makeID)).size === rows.length
        ? Effect.succeed([...rows].sort((a, b) => a.makeID - b.makeID))
        : error("makes", "Duplicate make ID in yard directory"),
    ),
  );

export const decodeRows = (body: string, locationId: number, makeId: number) =>
  search(body).pipe(
    Effect.flatMap((groups) => {
      const [matched] = groups;

      if (groups.length !== 1 || !matched || matched.locationID !== locationId)
        return error("search", "Expected one group for the requested yard");

      if (matched.exact.some((row) => row.makeID !== makeId))
        return error("search", "Exact-match row belongs to a different make");
      const seen = new Map<string, PullapartRow>();

      for (const raw of [...matched.exact, ...matched.other]) {
        if (raw.locID !== locationId)
          return error("search", "Row belongs to a different publishing yard");
        const vin = raw.vin.trim();

        if (vin && !seen.has(vin)) seen.set(vin, { ...raw, vin });
      }

      return Effect.succeed([...seen.values()]);
    }),
  );

export const decodeDetail = (body: string) =>
  detail(body).pipe(Effect.map((row) => Struct.omit(row, ["error"])));

export const decodeImage = (body: string) =>
  photo(body).pipe(
    Effect.map(({ webPath }) => {
      const path = webPath.trim();

      return path && path !== "Error retrieving image" ? path : null;
    }),
  );

export const decodeGeo = (body: string) =>
  geocode(body).pipe(
    Effect.flatMap(({ places }) => {
      const first = places[0];

      if (!first) return error("geo", "ZIP response contains no place");

      const point = {
        lat: Number(first.latitude),
        lng: Number(first.longitude),
      };

      return Schema.is(PullapartGeo)(point)
        ? Effect.succeed(point)
        : error("geo", "ZIP response contains invalid coordinates");
    }),
  );
