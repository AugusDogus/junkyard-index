import { describe, expect, test } from "bun:test";
import {
  ALGOLIA_VEHICLE_HIT_ATTRIBUTES,
  algoliaHitToSearchVehicle,
} from "~/lib/search-vehicles";
import type { SearchVehicle } from "~/lib/types";
import {
  notificationIntentPayloadIssues,
  parseNotificationIntentPayload,
} from "./notification-intent-payload";

function payload(previewVehicles: readonly unknown[]): string {
  return JSON.stringify({
    searchName: "Volvo S90",
    query: "volvo s90",
    match: { count: previewVehicles.length, previewVehicles },
    searchUrl: "https://junkyardindex.com/search?q=volvo+s90",
    searchId: "saved-search-1",
  });
}

// Required<> makes this fixture fail to compile when SearchVehicle gains
// a field, so a new producer field cannot skip the stored-payload parser.
const fullVehicle: Required<SearchVehicle> = {
  id: "1FTRX18L1XNB12345",
  year: 1999,
  make: "Ford",
  model: "F-150",
  sourceModel: "F150NEW",
  color: "Blue",
  vin: "1FTRX18L1XNB12345",
  stockNumber: "A-1",
  arrivalDate: { kind: "yard", date: "2026-11-27T00:00:00.000Z" },
  source: "row52",
  locationCode: "42",
  locationName: "Example Yard",
  locationCity: "Example City",
  state: "Texas",
  stateAbbr: "TX",
  lat: 30.1,
  lng: -97.7,
  distance: 12.5,
  section: "Trucks",
  row: "7",
  space: "3",
  imageUrl: "https://example.com/photo.jpg",
  detailsUrl: "https://example.com/vehicle",
  partsUrl: "https://example.com/parts",
  pricesUrl: "https://example.com/prices",
  engine: "4.6L V8",
  trim: "XLT",
  transmission: "Automatic",
  isMissing: true,
  missingSinceAt: "2026-11-26T07:00:00.000Z",
  missingRunCount: 2,
};

function parseError(value: string): unknown {
  try {
    parseNotificationIntentPayload(value);
  } catch (error) {
    return error;
  }
  throw new Error("Expected the payload to be rejected");
}

describe("parseNotificationIntentPayload", () => {
  // Shape of the production intents cancelled as invalid_intent_payload
  // from 2026-11-26 (search details replaced).
  test("parses stored preview vehicles that carry the yard's source model", () => {
    const stored = payload([
      {
        id: "YV1KS9606W1138329",
        year: 1998,
        make: "Volvo",
        model: "S90",
        color: "Silver",
        vin: "YV1KS9606W1138329",
        stockNumber: "1281-180853",
        arrivalDate: { kind: "yard", date: "2026-11-27T17:25:17.000Z" },
        source: "pyp",
        locationCode: "1281",
        locationName: "Pick Your Part - Monrovia",
        locationCity: "Monrovia",
        state: "California",
        stateAbbr: "CA",
        lat: 34.106723,
        lng: -118.00709,
        distance: null,
        section: "Cars",
        row: "C-64",
        space: "4",
        imageUrl: "https://cdn.pypapps.com/carbuy/front_left_corner.jpg",
        detailsUrl:
          "https://www.pyp.com/inventory/monrovia-1281/1998-volvo-s90/",
        partsUrl:
          "https://www.pyp.com/parts/monrovia-1281/?year=1998&make=Volvo&model=S90",
        pricesUrl: "https://www.pyp.com/prices/monrovia-1281/",
        sourceModel: "S90",
        isMissing: false,
        missingRunCount: 0,
      },
    ]);

    const parsed = parseNotificationIntentPayload(stored);

    expect(parsed.match.previewVehicles[0]?.sourceModel).toBe("S90");
  });

  test("round-trips every field the alert check writes for a search vehicle", () => {
    const parsed = parseNotificationIntentPayload(payload([fullVehicle]));

    expect(parsed.match.previewVehicles).toEqual([fullVehicle]);
  });

  test("parses every vehicle the Algolia hit mapper produces", () => {
    const hit = Object.fromEntries(
      ALGOLIA_VEHICLE_HIT_ATTRIBUTES.map((attribute) => [attribute, attribute]),
    );
    const vehicle = algoliaHitToSearchVehicle({
      ...hit,
      objectID: "1FTRX18L1XNB12345",
      vin: "1FTRX18L1XNB12345",
      source: "row52",
      year: 1999,
      isMissing: true,
      // Algolia stores missingSinceAt as epoch seconds.
      missingSinceAt: 1795676400,
      missingRunCount: 2,
      arrivalDate: "2026-11-27",
      _geoloc: { lat: 30.1, lng: -97.7 },
      _rankingInfo: { geoDistance: 100, geoPrecision: 10 },
    });
    if (!vehicle) throw new Error("Expected the hit to map to a vehicle");
    expect(vehicle.missingSinceAt).toBe("2026-11-26T07:00:00.000Z");
    expect(vehicle.distance).toBeGreaterThan(0);

    const parsed = parseNotificationIntentPayload(payload([vehicle]));

    expect(parsed.match.previewVehicles).toEqual([vehicle]);
  });
});

describe("notificationIntentPayloadIssues", () => {
  test("names each rejected path and key without payload values", () => {
    const issues = notificationIntentPayloadIssues(
      parseError(
        payload([
          {
            id: "YV1KS9606W1138329",
            secretNote: "do not log me",
          },
        ]),
      ),
    );

    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join("\n")).toContain("match.previewVehicles.0");
    expect(issues.join("\n")).not.toContain("do not log me");
    expect(issues.join("\n")).not.toContain("YV1KS9606W1138329");
  });

  test("reports an unrecognized vehicle field by name", () => {
    const issues = notificationIntentPayloadIssues(
      parseError(payload([{ ...fullVehicle, futureField: 1 }])),
    );

    expect(issues).toEqual([
      "match.previewVehicles.0 unrecognized_keys (futureField)",
    ]);
  });

  test("reports unreadable JSON without echoing it", () => {
    expect(notificationIntentPayloadIssues(parseError("{not json"))).toEqual([
      "(payload) invalid_json",
    ]);
  });
});
