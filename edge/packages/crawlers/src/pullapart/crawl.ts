import { Effect, Schema } from "effect";
import { reusablePullapartEnrichment, PullapartStoredEnrichment } from "./cache.ts";
import {
  checkPullapartIds,
  optionalDocument,
  reject,
  requiredDocument,
  type PullapartRead,
} from "./crawl-document.ts";
import type { PullapartMakePage } from "./closure.ts";
import { pullapartRequest } from "./request.ts";
import { pullapartVehicle, type PullapartCanonicalVehicle } from "./vehicle.ts";
import {
  decodeDetail,
  decodeGeo,
  decodeImage,
  decodeLocations,
  decodeMakes,
  decodeRows,
  type PullapartGeo,
  type PullapartLocation,
  type PullapartRow,
} from "./wire.ts";

export const pullapartLocations = Effect.fnUntraced(function* <E, R>(
  read: PullapartRead<E, R>,
  expectedIds: readonly number[],
) {
  if (!checkPullapartIds(expectedIds))
    return yield* reject(
      "manifest",
      "A verified list of unique Pull-A-Part location IDs is required.",
    );

  const locations = yield* decodeLocations(
    yield* requiredDocument(read, pullapartRequest.locations()),
  );

  const expected = new Set(expectedIds);

  if (
    locations.length !== expected.size ||
    locations.some((location) => !expected.has(location.locationID))
  )
    return yield* reject(
      "manifest",
      "The global location response differs from the verified Pull-A-Part yard roster.",
    );

  return locations;
});

export const pullapartGeo = Effect.fnUntraced(function* <E, R>(
  read: PullapartRead<E, R>,
  zip: string,
) {
  return yield* decodeGeo(
    yield* requiredDocument(read, pullapartRequest.geo(zip.trim().slice(0, 5))),
  );
});

export const pullapartMakes = Effect.fnUntraced(function* <E, R>(
  read: PullapartRead<E, R>,
  locationId: number,
) {
  return yield* decodeMakes(yield* requiredDocument(read, pullapartRequest.makes(locationId)));
});

type Unit = {
  runId: string;
  day: string;
  location: PullapartLocation;
  geo: PullapartGeo;
  makeId: number;
};

export const crawlPullapartMake = Effect.fnUntraced(function* <E, R, EC, RC>(
  unit: Unit,
  read: PullapartRead<E, R>,
  loadCached: (
    rows: readonly PullapartRow[],
  ) => Effect.Effect<readonly PullapartStoredEnrichment[], EC, RC>,
) {
  const { runId, day, location, geo, makeId } = unit;
  const midnight = new Date(day + "T00:00:00.000Z");

  if (
    !runId.trim() ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(day) ||
    !Number.isFinite(midnight.valueOf()) ||
    midnight.toISOString().slice(0, 10) !== day ||
    !checkPullapartIds([location.locationID]) ||
    !checkPullapartIds([makeId])
  )
    return yield* reject(
      "manifest",
      "Pull-A-Part make work requires a run, yard, make and a valid UTC crawl day.",
    );
  const locationId = location.locationID;

  const rows = yield* decodeRows(
    yield* requiredDocument(read, pullapartRequest.search(locationId, makeId)),
    locationId,
    makeId,
  );

  const requested = new Set(rows.map((row) => row.vin.trim()));
  const cached = new Map<string, PullapartStoredEnrichment>();

  const stored = yield* Schema.decodeUnknownEffect(Schema.Array(PullapartStoredEnrichment))(
    yield* loadCached(rows),
  ).pipe(
    Effect.mapError(() =>
      reject("enrichment", "A stored Pull-A-Part enrichment row has missing or invalid fields."),
    ),
  );

  for (const row of stored) {
    if (!requested.has(row.vin) || cached.has(row.vin))
      return yield* reject(
        "enrichment",
        "Pull-A-Part enrichment cache returned an unexpected or duplicate VIN.",
      );
    cached.set(row.vin, row);
  }

  const vehicles: PullapartCanonicalVehicle[] = [];
  const epochDay = midnight.valueOf() / 86_400_000;

  // Sequential enrichment prevents any further yard dispatch after a block or partial response.
  for (const row of rows) {
    const hit = reusablePullapartEnrichment(row, cached.get(row.vin.trim()), epochDay);
    let vehicle: PullapartCanonicalVehicle | null;

    if (hit) vehicle = pullapartVehicle(row, location, geo, { cached: hit });
    else {
      const detailBody = yield* optionalDocument(read, pullapartRequest.detail(row));
      const detail = detailBody === null ? null : yield* decodeDetail(detailBody);
      const imageBody = yield* optionalDocument(read, pullapartRequest.image(row));
      const imageUrl = imageBody === null ? null : yield* decodeImage(imageBody);
      vehicle = pullapartVehicle(row, location, geo, { detail, imageUrl });
    }

    if (vehicle) vehicles.push(vehicle);
  }

  return { runId, locationId, makeId, vehicles } satisfies PullapartMakePage;
});
