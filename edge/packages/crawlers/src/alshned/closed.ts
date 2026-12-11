import { Effect, Schema } from "effect";
import { inventoryVin } from "../inventory-vin.ts";
import { censusDigest } from "./archive.ts";
import { RejectedCensus, verifyBristolQuality } from "./census.ts";
import { ALSHNED_ORIGIN, alshnedDonorHandle, boundedInt } from "./native.ts";
import { ALSHNED_YARD } from "./yard.ts";

const optionalValue = Schema.NullOr(Schema.NonEmptyString);

const vehicle = Schema.Struct({
  source: Schema.Literal(ALSHNED_YARD.source),
  locationCode: Schema.Literal(ALSHNED_YARD.code),
  locationName: Schema.Literal(ALSHNED_YARD.name),
  locationCity: Schema.Literal(ALSHNED_YARD.city),
  state: Schema.Literal("Pennsylvania"),
  stateAbbr: Schema.Literal(ALSHNED_YARD.state),
  lat: Schema.Literal(ALSHNED_YARD.lat),
  lng: Schema.Literal(ALSHNED_YARD.lng),
  vin: Schema.NonEmptyString,
  year: boundedInt(1886, 2100),
  make: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  stockNumber: optionalValue,
  color: optionalValue,
  imageUrl: optionalValue,
  availableDate: Schema.Null,
  detailsUrl: Schema.String.check(
    Schema.makeFilter((url) => {
      const handle = alshnedDonorHandle(url);

      return handle !== null && url === ALSHNED_ORIGIN + "/products/" + handle;
    }),
  ),
  engine: optionalValue,
  transmission: optionalValue,
  partsUrl: Schema.Null,
  pricesUrl: Schema.Null,
  section: Schema.Null,
  row: Schema.Null,
  space: Schema.Null,
  trim: Schema.Null,
}).check(Schema.makeFilter((row) => inventoryVin(row.vin, String(row.year)) === row.vin));

const yard = Schema.Struct({
  source: Schema.Literal(ALSHNED_YARD.source),
  code: Schema.Literal(ALSHNED_YARD.code),
  name: Schema.Literal(ALSHNED_YARD.name),
  operator: Schema.Literal(ALSHNED_YARD.operator),
  address: Schema.Literal(ALSHNED_YARD.address),
  city: Schema.Literal(ALSHNED_YARD.city),
  state: Schema.Literal(ALSHNED_YARD.state),
  postalCode: Schema.Literal(ALSHNED_YARD.postalCode),
  phone: Schema.Literal(ALSHNED_YARD.phone),
  email: Schema.Null,
  websiteUrl: Schema.Literal(ALSHNED_YARD.websiteUrl),
  lat: Schema.Literal(ALSHNED_YARD.lat),
  lng: Schema.Literal(ALSHNED_YARD.lng),
});

const count = boundedInt(0, 24000);

const closed = Schema.Struct({
  vehicles: Schema.Array(vehicle).check(Schema.isMaxLength(24000)),
  yards: Schema.Tuple([yard]),
  observedVins: Schema.Array(
    Schema.String.check(
      Schema.isPattern(/^(?:[A-HJ-NPR-Z0-9]{17}|(?=[A-Z0-9]*[0-9])[A-Z0-9]{5,16})$/),
    ),
  ),
  accounting: Schema.Struct({
    recordsProcessed: count,
    recordsRejected: count,
    recordsExcluded: count,
    duplicateVehicles: count,
  }),
});

export function readBristolClosure(raw: string, digest: string, previous: number) {
  return Effect.gen(function* () {
    const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(closed))(raw, {
      onExcessProperty: "error",
    }).pipe(
      Effect.mapError(
        () =>
          new RejectedCensus({
            message: "Invalid Bristol closure. Reconcile the dated R2 receipt before publication.",
          }),
      ),
    );

    const accepted = new Set(data.vehicles.map((row) => row.vin));
    const observed = new Set(data.observedVins);

    if (
      censusDigest(data) !== digest ||
      accepted.size !== data.vehicles.length ||
      observed.size !== data.observedVins.length ||
      data.vehicles.some((row) => !observed.has(row.vin))
    )
      return yield* new RejectedCensus({
        message:
          "Bristol closure digest, VIN uniqueness or presence differs. Preserve the last publication.",
      });
    yield* verifyBristolQuality(accepted.size, data.accounting, previous);

    return data;
  });
}
