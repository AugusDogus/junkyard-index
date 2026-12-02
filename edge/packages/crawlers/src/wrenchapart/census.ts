import { Effect } from "effect";
import {
  readLocations,
  readVehicles,
  WrenchApartArchiveError,
  type WrenchApartResponses,
} from "./documents.ts";
import { wrenchApartVehicle, wrenchApartYard } from "./snapshot.ts";

export { WrenchApartArchiveError, WrenchApartBodies, WrenchApartResponses } from "./documents.ts";

function projectYard(
  location: NonNullable<ReturnType<typeof wrenchApartYard>>,
  records: Effect.Success<ReturnType<typeof readVehicles>>,
) {
  const vehicles = new Map<string, NonNullable<ReturnType<typeof wrenchApartVehicle>>>();
  let rejected = 0;
  let duplicates = 0;

  for (const record of records) {
    const vehicle = wrenchApartVehicle(record, location);

    if (!vehicle) rejected++;
    else if (vehicles.has(vehicle.vin)) duplicates++;
    else vehicles.set(vehicle.vin, vehicle);
  }

  return {
    yard: location.yard,
    vehicles: [...vehicles.values()],
    raw: records.length,
    rejected,
    duplicates,
  };
}

export type WrenchApartYardCensus = ReturnType<typeof projectYard>;

/** Replay each complete legacy directory / catalog pair in stable yard ID order. */
export const walkWrenchApart = Effect.fnUntraced(function* <E, R>(
  responses: typeof WrenchApartResponses.Type,
  onYard: (census: WrenchApartYardCensus) => Effect.Effect<void, E, R>,
) {
  let roster: number[] = [];

  for (const [ordinal, response] of responses.entries()) {
    const locations = yield* readLocations(response.directory);
    const sorted = [...locations].sort((a, b) => a.id - b.id);
    const ids = sorted.map(({ id }) => id);

    if (ordinal === 0) roster = ids;
    const location = sorted[ordinal];

    if (
      !location ||
      ids.length !== responses.length ||
      ids.some((id, index) => id !== roster[index])
    )
      return yield* new WrenchApartArchiveError({
        message:
          "Wrench-A-Part directory changed or a yard catalog is missing. Replay one complete day with a consistent roster.",
      });

    const yard = wrenchApartYard(location);

    if (!yard)
      return yield* new WrenchApartArchiveError({
        message: `Wrench-A-Part yard ${location.id} lacks a name, city, state or usable coordinates. Retain the last accepted inventory until its directory is complete.`,
      });

    const records = yield* readVehicles(location.id, response.catalog);
    const census = projectYard(yard, records);

    if (!census.vehicles.length)
      return yield* new WrenchApartArchiveError({
        message: `Wrench-A-Part yard ${location.id} has no valid vehicles. Inspect the retained catalog before publishing.`,
      });

    yield* onYard(census);
  }
});
