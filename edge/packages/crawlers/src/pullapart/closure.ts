import { Effect, Schema } from "effect";
import { checkPullapartIds, reject } from "./crawl-document.ts";
import { PullapartCanonicalVehicle } from "./vehicle.ts";

const scope = {
  runId: Schema.NonEmptyString,
  locationId: Schema.Int.check(Schema.isGreaterThan(0)),
};

export const PullapartMakePage = Schema.Struct({
  ...scope,
  makeId: Schema.Int.check(Schema.isGreaterThan(0)),
  vehicles: Schema.Array(PullapartCanonicalVehicle),
});

export type PullapartMakePage = typeof PullapartMakePage.Type;

export const PullapartYardClosure = Schema.Struct({
  ...scope,
  makeIds: Schema.Array(Schema.Int),
  vehicles: Schema.Array(PullapartCanonicalVehicle),
});

export type PullapartYardClosure = typeof PullapartYardClosure.Type;

// The caller reads each immutable make object by digest. Only this complete return authorizes staging a yard.
export const closePullapartYard = Effect.fnUntraced(function* <E, R>(
  runId: string,
  locationId: number,
  expectedMakeIds: readonly number[],
  loadMake: (makeId: number) => Effect.Effect<unknown, E, R>,
) {
  if (
    !runId.trim() ||
    !checkPullapartIds([locationId]) ||
    (expectedMakeIds.length > 0 && !checkPullapartIds(expectedMakeIds))
  )
    return yield* reject(
      "closure",
      "The Pull-A-Part closure requires an identified yard and a unique make roster.",
    );
  const makeIds = [...expectedMakeIds].sort((a, b) => a - b);
  const vehicles: PullapartCanonicalVehicle[] = [];

  for (const makeId of makeIds) {
    const page = yield* Schema.decodeUnknownEffect(PullapartMakePage)(yield* loadMake(makeId)).pipe(
      Effect.mapError(() =>
        reject("closure", "Missing or malformed Pull-A-Part make object. Preserve this yard."),
      ),
    );

    if (page.runId !== runId || page.locationId !== locationId || page.makeId !== makeId)
      return yield* reject(
        "closure",
        "A Pull-A-Part make page belongs to a different run, yard or make.",
      );

    for (const vehicle of page.vehicles) {
      if (vehicle.locationCode !== String(locationId) || !vehicle.vin.trim())
        return yield* reject("closure", "A Pull-A-Part vehicle has a foreign yard or blank VIN.");
      // Cross-make duplicates remain visible to source-wide VIN arbitration and acceptance.
      vehicles.push(vehicle);
    }
  }

  return { runId, locationId, makeIds, vehicles } satisfies PullapartYardClosure;
});
