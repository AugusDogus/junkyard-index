import { row52Catalog, row52Vehicle } from "@junkyard-index/crawlers/row52-catalog";
import {
  Row52DirectoryPage,
  Row52VehiclePage,
  type Row52Location,
} from "@junkyard-index/crawlers/row52-native";
import { Effect, Schema } from "effect";
import type { CensusPart, CensusVehicle } from "../publication/contracts.ts";
import { refuse, Row52Checkpoint, type Row52Cursor } from "./closure.ts";

type SourceRequest = { kind: "directory" | "vehicles"; url: string; localYards: readonly string[] };

const origin = "https://api.row52.com";
const decoder = new TextDecoder("utf-8", { fatal: true });

function directoryRequest(skip: number): SourceRequest {
  // Preserve the ordinary URL encoding and parameter order used by the admission digest.
  const path = "/odata/Locations/Row52.Search(postalCode='null',%20distance=0)";
  const count = skip === 0 ? "&$count=true" : "";
  const query = "?$filter=isPublishable%20eq%20true&$orderby=name%20asc";

  return {
    kind: "directory",
    url: origin + path + query + count + "&$top=100&$skip=" + skip,
    localYards: [],
  };
}

function vehicleRequest(ids: readonly number[], skip: number, count: boolean): SourceRequest {
  const query = new URLSearchParams({
    $filter: "isActive eq true and (" + ids.map((id) => "locationId eq " + id).join(" or ") + ")",
    $expand: "model($expand=make),location($expand=state),images",
    $orderby: "dateAdded desc",
    $top: "1000",
    $skip: String(skip),
  });

  if (count) query.set("$count", "true");

  return {
    kind: "vehicles",
    url: origin + "/odata/Vehicles?" + query,
    localYards: ids.map(String).sort(),
  };
}

// The caller supplies an admitted transport or an archive reader. A failed read ends this
// checkpoint before it can advance or issue another request.
export function acquireRow52Chunk<E, R>(
  before: Row52Cursor,
  excludedLocationIds: readonly number[],
  pageLimit: number,
  partOffset: number,
  read: (request: SourceRequest) => Effect.Effect<Uint8Array, E, R>,
) {
  return Effect.gen(function* () {
    let cursor = yield* Schema.decodeUnknownEffect(Row52Checkpoint.fields.before)(before);

    if (
      !Number.isSafeInteger(pageLimit) ||
      pageLimit < 0 ||
      pageLimit > 63 ||
      cursor.skip % 1000 !== 0 ||
      (!cursor.locationIds.length && cursor.skip !== 0)
    )
      return yield* refuse(
        "Invalid Row52 page limit or resume offset. Restore the winning cursor.",
      );

    let requests = 0;

    const body = (request: SourceRequest) =>
      Effect.gen(function* () {
        if (requests >= 64)
          return yield* refuse("Row52 exceeded its 64-document checkpoint limit.");
        requests++;
        const bytes = yield* read(request);

        if (bytes.length === 0 || bytes.length > 8 * 1024 * 1024)
          return yield* refuse("Missing or oversized Row52 response.");

        return yield* Effect.try({
          try: () => decoder.decode(bytes),
          catch: () => refuse("Invalid UTF-8 in a Row52 response."),
        });
      });

    const locations: Row52Location[] = [];
    let directoryTotal: number | undefined;

    while (true) {
      const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Row52DirectoryPage))(
        yield* body(directoryRequest(locations.length)),
      );

      directoryTotal ??= page["@odata.count"];
      locations.push(...page.value);

      if (
        page.value.length < 100 ||
        (directoryTotal !== undefined && locations.length >= directoryTotal)
      )
        break;
    }

    const catalog = row52Catalog(locations, excludedLocationIds);
    const parts: CensusPart[] = [];
    let groupTotal: number | undefined;
    let pages = 0;

    while (pages < pageLimit) {
      const ids = cursor.locationIds.length
        ? cursor.locationIds
        : [...catalog.locations.keys()].filter((id) => id > cursor.afterLocationId).slice(0, 19);

      if (!ids.length) break;

      const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Row52VehiclePage))(
        yield* body(vehicleRequest(ids, cursor.skip, pages === 0 || cursor.skip === 0)),
      );

      groupTotal ??= page["@odata.count"];
      const vehicles: CensusVehicle[] = [];

      for (const row of page.value) {
        if (!ids.includes(row.locationId))
          return yield* refuse("A Row52 donor belongs to a yard outside its request.");
        const vehicle = row52Vehicle(row, catalog.locations);

        if (vehicle) vehicles.push(vehicle);
      }

      parts.push({
        ordinal: partOffset + pages,
        vehicles,
        observed: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
        yards: pages === 0 ? catalog.yards : [],
        raw: page.value.length,
        processed: vehicles.length,
        rejected: 0,
      });
      pages++;
      const nextSkip = cursor.skip + 1000;

      if (page.value.length < 1000 || (groupTotal !== undefined && nextSkip >= groupTotal)) {
        cursor = { afterLocationId: Math.max(...ids), locationIds: [], skip: 0 };
        groupTotal = undefined;
      } else {
        cursor = { afterLocationId: cursor.afterLocationId, locationIds: ids, skip: nextSkip };
      }
    }

    if (!pages)
      parts.push({
        ordinal: partOffset,
        vehicles: [],
        observed: [],
        yards: catalog.yards,
        raw: 0,
        processed: 0,
        rejected: 0,
      });

    const complete =
      !cursor.locationIds.length &&
      ![...catalog.locations.keys()].some((id) => id > cursor.afterLocationId);

    return { after: cursor, complete, pages, parts, yards: catalog.yards };
  });
}
