import { createHash } from "node:crypto";
import { Context, Effect, Schema } from "effect";

const origin = "https://api.wrenchapart.com";
export const locationsUrl = `${origin}/locations`;
export const vehiclesUrl = (locationId: number) => `${origin}/v1/vehicles?locationId=${locationId}`;

const id = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const optionalNumber = Schema.optionalKey(Schema.NullOr(Schema.Finite));
const namedItem = Schema.Struct({ name: Schema.String });

const Location = Schema.Struct({
  id,
  name: optionalText,
  slug: optionalText,
  street: optionalText,
  city: optionalText,
  state: optionalText,
  zip: optionalText,
  phone: optionalText,
  geoLat: optionalNumber,
  geoLng: optionalNumber,
});

const Vehicle = Schema.Struct({
  yard: id,
  vin: optionalText,
  modelYear: optionalNumber,
  make: Schema.optionalKey(Schema.NullOr(namedItem)),
  model: Schema.optionalKey(Schema.NullOr(namedItem)),
  photo: optionalText,
  color: optionalText,
  stockNumber: optionalText,
  dateAdded: optionalText,
  row: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: optionalNumber }))),
});

export type WrenchApartLocation = typeof Location.Type;

export type WrenchApartVehicle = typeof Vehicle.Type;

const Receipt = Schema.Struct({
  url: Schema.String,
  status: Schema.Int,
  contentRange: Schema.NullOr(Schema.String),
  link: Schema.NullOr(Schema.String),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_000_000 })),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export const WrenchApartResponses = Schema.NonEmptyArray(
  Schema.Struct({ directory: Receipt, catalog: Receipt }),
);

export class WrenchApartArchiveError extends Schema.TaggedError<WrenchApartArchiveError>()(
  "WrenchApartArchiveError",
  { message: Schema.String },
) {}

export class WrenchApartBodies extends Context.Service<
  WrenchApartBodies,
  { read: (receipt: typeof Receipt.Type) => Effect.Effect<Uint8Array, WrenchApartArchiveError> }
>()("@junkyard-index/WrenchApartBodies") {}

function read(allowedUrl: string, receipt: typeof Receipt.Type) {
  return Effect.gen(function* () {
    if (
      receipt.url !== allowedUrl ||
      receipt.status !== 200 ||
      receipt.contentRange !== null ||
      receipt.link !== null
    )
      return yield* new WrenchApartArchiveError({
        message: `Wrench-A-Part response for ${allowedUrl} is missing, redirected or partial. Capture a complete response before publishing.`,
      });

    const archive = yield* WrenchApartBodies;
    const bytes = yield* archive.read(receipt);

    if (
      bytes.byteLength !== receipt.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== receipt.sha256
    )
      return yield* new WrenchApartArchiveError({
        message: `Wrench-A-Part response for ${allowedUrl} differs from its receipt. Restore the original body bytes.`,
      });

    return yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () =>
        new WrenchApartArchiveError({
          message: `Wrench-A-Part response for ${allowedUrl} contains invalid UTF-8.`,
        }),
    });
  });
}

export const readLocations = (receipt: typeof Receipt.Type) =>
  read(locationsUrl, receipt).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.NonEmptyArray(Location).check(
            Schema.makeFilter(
              (locations) => new Set(locations.map(({ id }) => id)).size === locations.length,
            ),
          ),
        ),
      ),
    ),
  );

export const readVehicles = (locationId: number, receipt: typeof Receipt.Type) =>
  read(vehiclesUrl(locationId), receipt).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.NonEmptyArray(Vehicle).check(
            Schema.makeFilter((vehicles) => vehicles.every(({ yard }) => yard === locationId)),
          ),
        ),
      ),
    ),
  );
