import { Equal, Option, Schema } from "effect";
import type { PullapartRow } from "./wire.ts";

const id = Schema.Int.check(Schema.isGreaterThan(0));
const ids = { locationId: id, ticketId: id, lineId: id };

const locator = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("locations") }),
  Schema.Struct({
    kind: Schema.Literal("geo"),
    zip: Schema.String.check(Schema.isPattern(/^\d{5}$/)),
  }),
  Schema.Struct({ kind: Schema.Literal("makes"), locationId: id }),
  Schema.Struct({ kind: Schema.Literal("search"), locationId: id, makeId: id }),
  Schema.Struct({ kind: Schema.Literal("detail"), ...ids }),
  Schema.Struct({ kind: Schema.Literal("image"), ...ids }),
]);

type Locator = typeof locator.Type;

export type PullapartRequest = Locator & {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly yard: string | null;
};

const inventory = "https://inventoryservice.pullapart.com";
const accept = { Accept: "application/json" } as const;

function descriptor(key: Locator): PullapartRequest {
  const get = (url: string, yard: string | null): PullapartRequest => ({
    ...key,
    url,
    yard,
    method: "GET",
    headers: { ...accept },
  });

  switch (key.kind) {
    case "locations":
      return get("https://externalinterchangeservice.pullapart.com/interchange/GetLocations", null);
    case "geo":
      return get("https://api.zippopotam.us/us/" + key.zip, null);
    case "makes":
      return get(inventory + "/Make/OnYard?locations=" + key.locationId, String(key.locationId));
    case "search":
      return {
        ...key,
        method: "POST",
        url: inventory + "/Vehicle/Search",
        yard: String(key.locationId),
        headers: { ...accept, "Content-Type": "application/json" },
        body: JSON.stringify({
          Locations: [key.locationId],
          MakeID: key.makeId,
          Models: [],
          Years: [],
        }),
      };
    case "detail":
      return get(
        inventory + "/VehicleExtendedInfo/" + [key.locationId, key.ticketId, key.lineId].join("/"),
        String(key.locationId),
      );
    case "image": {
      const q = new URLSearchParams({
        locID: String(key.locationId),
        ticketID: String(key.ticketId),
        lineID: String(key.lineId),
        programID: "35",
        imageIndex: "1",
      });

      return get(
        "https://imageservice.pullapart.com/img/retrieveimage/?" + q.toString(),
        String(key.locationId),
      );
    }
  }
}

type VehicleKey = Pick<PullapartRow, "locID" | "ticketID" | "lineID">;

const nativeKey = (row: VehicleKey) => ({
  locationId: row.locID,
  ticketId: row.ticketID,
  lineId: row.lineID,
});

export const pullapartRequest = {
  locations: () => descriptor({ kind: "locations" }),
  geo: (zip: string) => descriptor({ kind: "geo", zip: zip.trim().slice(0, 5) }),
  makes: (locationId: number) => descriptor({ kind: "makes", locationId }),
  search: (locationId: number, makeId: number) =>
    descriptor({ kind: "search", locationId, makeId }),
  detail: (row: VehicleKey) => descriptor({ kind: "detail", ...nativeKey(row) }),
  image: (row: VehicleKey) => descriptor({ kind: "image", ...nativeKey(row) }),
};

// Decode only the source arguments. The equality check independently reconstructs every wire field.
export function isPullapartRequest(request: unknown): request is PullapartRequest {
  const parsed = Schema.decodeUnknownOption(locator)(request);

  return Option.isSome(parsed) && Equal.equals(request, descriptor(parsed.value));
}
