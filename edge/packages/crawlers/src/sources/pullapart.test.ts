import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay, PriorRunSnapshot } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { PULLAPART_SOURCE, shouldRefreshPullapartEnrichment } from "./pullapart.ts";

const DAY: IngestionDay = "2026-12-28";
const RUN_ID = "test-pullapart-run";

const BASE_LOCATION = {
  idNumber: 3,
  nameItem: "Atlanta South",
  locationID: 3,
  locationName: "Atlanta South",
  address1: "1540 Henrico Road",
  address2: "",
  cityName: "Conley",
  stateName: "GA",
  zipCode: "30288",
  siteTypeID: 3,
  phone: "770-242-8844",
  phoneCarBuying: "770-800-3118",
  phoneUsedCar: "404-600-1307",
  distanceInMiles: 0,
  taxRate: 0.08,
  warrantyDays: 32,
  coreDays: 32,
  allowsCashReturns: 0,
  email: "Atlanta@pullapart.com",
  passcodeForMiscItems: false,
  retailEmail: "atl1Retail@pullapart.com",
  environmentalFeeRate: 0.1,
  environmentalFeeCap: 1000000,
  locationShortName: "atl1",
};

function makeLocation(overrides?: Partial<typeof BASE_LOCATION>) {
  return { ...BASE_LOCATION, ...overrides };
}

const BASE_MAKE = {
  makeID: 6,
  makeName: "ACURA",
  rareFind: false,
  dateModified: "2026-01-22T00:00:00Z",
  dateCreated: "2026-01-22T00:00:00Z",
};

function makeMake(overrides?: Partial<typeof BASE_MAKE>) {
  return { ...BASE_MAKE, ...overrides };
}

interface RawVehicleFixture {
  readonly vinID: number;
  readonly ticketID: number;
  readonly lineID: number;
  readonly locID: number;
  readonly locName: string;
  readonly makeID: number;
  readonly makeName: string;
  readonly modelID: number;
  readonly modelName: string;
  readonly modelYear: number;
  readonly row: number | string;
  readonly vin: string;
  readonly dateYardOn: string | null;
  readonly vinDecodedId: number | null;
  readonly extendedInfo: unknown;
}

const BASE_RAW_VEHICLE: RawVehicleFixture = {
  vinID: 1236492,
  ticketID: 1191613,
  lineID: 12,
  locID: 3,
  locName: "Atlanta South",
  makeID: 6,
  makeName: "ACURA",
  modelID: 10,
  modelName: "MDX",
  modelYear: 2006,
  row: 304,
  vin: "2HNYD18866H537719",
  dateYardOn: "2026-01-22T12:46:20.98",
  vinDecodedId: 13226,
  extendedInfo: null,
};

function makeRawVehicle(overrides?: Partial<RawVehicleFixture>): RawVehicleFixture {
  return { ...BASE_RAW_VEHICLE, ...overrides };
}

function makeZipGeo(lat = "33.6477", lng = "-84.3372") {
  return {
    places: [
      {
        latitude: lat,
        longitude: lng,
        "place name": "Conley",
        state: "Georgia",
        "state abbreviation": "GA",
      },
    ],
  };
}

function jsonEntry(input: {
  readonly method?: "GET" | "POST";
  readonly url: string;
  readonly requestBody?: string | null;
  readonly status?: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}): RecordedPageEntry {
  return rawEntry({
    ...input,
    bodyText: JSON.stringify(input.body),
  });
}

function rawEntry(input: {
  readonly method?: "GET" | "POST";
  readonly url: string;
  readonly requestBody?: string | null;
  readonly status?: number;
  readonly bodyText: string;
  readonly headers?: Readonly<Record<string, string>>;
}): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "pullapart",
      day: DAY,
      runId: RUN_ID,
      request: {
        method: input.method ?? "GET",
        url: input.url,
        requestBody: input.requestBody ?? null,
      },
      response: {
        status: input.status ?? 200,
        finalUrl: input.url,
        headers: {
          "content-type": "application/json; charset=utf-8",
          ...input.headers,
        },
      },
    },
    bodyText: input.bodyText,
  };
}

function makeRecording(pages: readonly RecordedPageEntry[]): RecordedRun {
  return {
    source: "pullapart",
    day: DAY,
    runId: RUN_ID,
    pages,
  };
}

function searchBody(locationID: number, makeID: number): string {
  return JSON.stringify({
    Locations: [locationID],
    MakeID: makeID,
    Models: [],
    Years: [],
  });
}

function makePriorVehicle(overrides?: Partial<CensusVehicle>): CensusVehicle {
  return {
    source: "pullapart",
    vin: "2HNYD18866H537719",
    year: 2006,
    make: "Acura",
    model: "MDX",
    color: "Black",
    stockNumber: "1191613",
    imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/prior.png",
    availableDate: "2026-01-22T00:00:00.000Z",
    locationCode: "3",
    locationName: "Pull-A-Part - Atlanta South",
    locationCity: "Conley",
    state: "Georgia",
    stateAbbr: "GA",
    lat: 33.6477,
    lng: -84.3372,
    section: null,
    row: "304",
    space: null,
    detailsUrl:
      "https://www.pullapart.com/inventory/search/?LocationID=3&LocationPage=True&Locations=3&MakeID=6&Models=10&Years=2006#results",
    partsUrl: null,
    pricesUrl: null,
    engine: "3.5L V6",
    trim: "Touring",
    transmission: "5-Speed Automatic",
    ...overrides,
  };
}

function findEpochDayFor(vin: string, shouldRefresh: boolean): number {
  const baseEpochDay = Math.floor(Date.UTC(2026, 11, 28) / 86_400_000);

  for (let offset = 0; offset < 7; offset += 1) {
    const day = baseEpochDay + offset;

    if (shouldRefreshPullapartEnrichment(vin, day) === shouldRefresh) return day;
  }

  throw new Error(`No matching epoch day found for ${vin}`);
}

describe("PULLAPART_SOURCE", () => {
  test("crawls Pull-A-Part and U-Pull-&-Pay yards, dedupes shared ZIPs, and maps all canonical fields", async () => {
    const atlanta = makeLocation();

    const denver = makeLocation({
      idNumber: 40,
      nameItem: "Denver",
      locationID: 40,
      locationName: "Denver",
      address1: "5050 Federal Blvd",
      address2: "Suite B",
      cityName: "Denver",
      stateName: "CO",
      zipCode: "30288-1234",
      siteTypeID: 5,
      phone: "303-555-0100",
    });

    const acura = makeRawVehicle();

    const subaru = makeRawVehicle({
      vinID: 999,
      ticketID: 1034639,
      lineID: 4,
      locID: 40,
      locName: "Denver",
      makeID: 12,
      makeName: "SUBARU",
      modelID: 99,
      modelName: "OUTBACK",
      modelYear: 2016,
      row: "B12",
      vin: "4s4bsbnc2g3215403",
      dateYardOn: "2026-12-20T09:15:00",
    });

    const recording = makeRecording([
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [denver, atlanta],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo("33.6477", "-84.3372"),
        headers: { "cf-cache-status": "HIT", age: "1200" },
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [{ locationID: 3, exact: [acura], other: [], inventory: null }],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1191613/12",
        body: {
          trim: "Touring w/Navi",
          driveType: "AWD",
          fuelType: "G",
          engineBlock: "V",
          engineCylinders: 6,
          engineSize: 3.5,
          engineAspiration: "N/A",
          transType: "A",
          transSpeeds: 5,
          style: "AWD Touring 4dr SUV w/Navi",
          color: "BLACK",
        },
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=1191613&lineID=12&programID=35&imageIndex=1",
        body: {
          webPath:
            "https://papimages.blob.core.windows.net/carinventory/3/2026/01/20260122131716_3_1191613_12.png",
          filePath: "",
        },
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=40",
        body: [makeMake({ makeID: 12, makeName: "SUBARU" })],
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(40, 12),
        body: [{ locationID: 40, exact: [subaru], other: [], inventory: null }],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/40/1034639/4",
        body: {
          trim: "Limited",
          engineBlock: "H",
          engineCylinders: "4",
          engineSize: "2.5",
          engineAspiration: "Turbo",
          transType: "CVT",
          transSpeeds: null,
          color: "SILVER",
        },
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=40&ticketID=1034639&lineID=4&programID=35&imageIndex=1",
        body: {
          webPath: "Error retrieving image",
          filePath: "",
        },
      }),
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.requestsServed).toBe(10);
    expect(result.vehicles).toHaveLength(2);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      throw new Error("Expected Complete");
    }

    const acceptedYards = result.finalOutcome.outcomes.flatMap((o) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(o) ? [o.yard] : [],
    );

    expect(acceptedYards).toHaveLength(2);
    expect(acceptedYards[0]).toMatchObject({
      code: "3",
      name: "Pull-A-Part - Atlanta South",
      operator: "Pull-A-Part",
      address: "1540 Henrico Road",
      city: "Conley",
      state: "GA",
      stateName: "Georgia",
      postalCode: "30288",
      lat: null,
      lng: null,
      websiteUrl: null,
      phone: "770-242-8844",
      email: null,
      service: { kind: "self_service" },
    });
    expect(acceptedYards[1]).toMatchObject({
      code: "40",
      name: "U-Pull-&-Pay - Denver",
      operator: "U-Pull-&-Pay",
      address: "5050 Federal Blvd, Suite B",
      city: "Denver",
      state: "CO",
      stateName: "Colorado",
      postalCode: "30288-1234",
      lat: null,
      lng: null,
    });

    const atlVehicle = result.vehicles.find((v) => v.vehicle.locationCode === "3")?.vehicle;
    const denVehicle = result.vehicles.find((v) => v.vehicle.locationCode === "40")?.vehicle;

    expect(atlVehicle).toEqual({
      source: "pullapart",
      vin: "2HNYD18866H537719",
      year: 2006,
      make: "Acura",
      model: "MDX",
      color: "Black",
      stockNumber: "1191613",
      imageUrl:
        "https://papimages.blob.core.windows.net/carinventory/3/2026/01/20260122131716_3_1191613_12.png",
      availableDate: "2026-01-22T00:00:00.000Z",
      locationCode: "3",
      locationName: "Pull-A-Part - Atlanta South",
      locationCity: "Conley",
      state: "Georgia",
      stateAbbr: "GA",
      lat: 33.6477,
      lng: -84.3372,
      section: null,
      row: "304",
      space: null,
      detailsUrl:
        "https://www.pullapart.com/inventory/search/?LocationID=3&LocationPage=True&Locations=3&MakeID=6&Models=10&Years=2006#results",
      partsUrl: null,
      pricesUrl: null,
      engine: "3.5L V6",
      trim: "Touring w/Navi",
      transmission: "5-Speed Automatic",
    });

    expect(denVehicle).toMatchObject({
      vin: "4S4BSBNC2G3215403",
      make: "Subaru",
      model: "OUTBACK",
      color: "Silver",
      imageUrl: null,
      availableDate: "2026-12-20T00:00:00.000Z",
      locationName: "U-Pull-&-Pay - Denver",
      row: "B12",
      detailsUrl:
        "https://www.upullandpay.com/inventory/search/?LocationID=40&LocationPage=True&Locations=40&MakeID=12&Models=99&Years=2016#results",
      engine: "2.5L H4 Turbo",
      trim: "Limited",
      transmission: "CVT",
    });
  });

  test("refreshes every VIN on exactly one day in a seven-day window", () => {
    const startEpochDay = Math.floor(Date.UTC(2026, 7, 23) / 86_400_000);

    const refreshDays = Array.from({ length: 7 }, (_, offset) =>
      shouldRefreshPullapartEnrichment("2HNYD18866H537719", startEpochDay + offset),
    );

    expect(refreshDays.filter(Boolean)).toHaveLength(1);
  });

  test("reuses prior enrichment on non-refresh day without detail/image requests, and refreshes on cohort day or ticket change", async () => {
    const vin = "2HNYD18866H537719";
    const nonRefreshDay = findEpochDayFor(vin, false);
    const refreshDay = findEpochDayFor(vin, true);

    const basePages: readonly RecordedPageEntry[] = [
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [{ locationID: 3, exact: [makeRawVehicle()], other: [], inventory: null }],
      }),
    ];

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([["3", 1]]),
      priorVehiclesByYard: new Map([["3", [makePriorVehicle()]]]),
    };

    // 1. Non-refresh day with matching yard + ticket -> zero detail/image calls.
    const cachedRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: makeRecording(basePages),
        priorState,
        baseTimeMs: nonRefreshDay * 86_400_000 + 3_600_000,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(cachedRes.finalOutcome)).toBe(true);
    expect(cachedRes.requestsServed).toBe(4);
    expect(cachedRes.vehicles).toHaveLength(1);
    expect(cachedRes.vehicles[0]?.vehicle).toMatchObject({
      color: "Black",
      imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/prior.png",
      engine: "3.5L V6",
      trim: "Touring",
      transmission: "5-Speed Automatic",
    });

    // 2. Refresh cohort day -> fetches detail + image even though yard + ticket match.
    const refreshedRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: makeRecording([
          ...basePages,
          jsonEntry({
            url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1191613/12",
            body: {
              trim: "Updated Trim",
              engineBlock: "V",
              engineCylinders: 6,
              engineSize: 3.7,
              transType: "M",
              transSpeeds: 6,
              color: "BLUE",
            },
          }),
          jsonEntry({
            url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=1191613&lineID=12&programID=35&imageIndex=1",
            body: {
              webPath: "https://papimages.blob.core.windows.net/carinventory/3/fresh.png",
              filePath: "",
            },
          }),
        ]),
        priorState,
        baseTimeMs: refreshDay * 86_400_000 + 3_600_000,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(refreshedRes.finalOutcome)).toBe(true);
    expect(refreshedRes.requestsServed).toBe(6);
    expect(refreshedRes.vehicles[0]?.vehicle).toMatchObject({
      color: "Blue",
      imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/fresh.png",
      engine: "3.7L V6",
      trim: "Updated Trim",
      transmission: "6-Speed Manual",
    });

    // 3. Non-refresh day when ticket changed -> fetches detail + image.
    const changedTicketPrior: PriorRunSnapshot = {
      priorCountsByYard: new Map([["3", 1]]),
      priorVehiclesByYard: new Map([["3", [makePriorVehicle({ stockNumber: "999999" })]]]),
    };

    const ticketChangedRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: makeRecording([
          ...basePages,
          jsonEntry({
            url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1191613/12",
            status: 404,
            body: {},
          }),
          jsonEntry({
            url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=1191613&lineID=12&programID=35&imageIndex=1",
            status: 404,
            body: {},
          }),
        ]),
        priorState: changedTicketPrior,
        baseTimeMs: nonRefreshDay * 86_400_000 + 3_600_000,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(ticketChangedRes.finalOutcome)).toBe(true);
    expect(ticketChangedRes.requestsServed).toBe(6);
    expect(ticketChangedRes.vehicles[0]?.vehicle).toMatchObject({
      color: null,
      imageUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  });

  test("falls back to extendedInfo, handles invalid dates, deduplicates VINs, and skips enrichment for invalid VINs", async () => {
    const validRow = makeRawVehicle({
      dateYardOn: "2026-02-31",
      extendedInfo: {
        exteriorColor: "silver",
        trim: "Base",
        engineDescription: "2.4L I4",
        transmissionDescription: "Automatic",
      },
    });

    const validRow2 = makeRawVehicle({
      ticketID: 1191615,
      lineID: 14,
      vin: "1HGCM82633A004352",
      dateYardOn: "not-a-date",
    });

    const validRow3 = makeRawVehicle({
      ticketID: 1191616,
      lineID: 15,
      vin: "1G1ZB5ST0LF900001",
    });

    const dupRow = makeRawVehicle({
      ticketID: 1191614,
      lineID: 13,
      row: 999,
    });

    const invalidVinRow = makeRawVehicle({
      ticketID: 1089850,
      lineID: 1,
      vin: "1FMCU9EO6BKC16935",
      modelYear: 2011,
    });

    const recording = makeRecording([
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [
          {
            locationID: 3,
            exact: [validRow, validRow2, validRow3, invalidVinRow],
            other: [dupRow],
            inventory: null,
          },
        ],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1191613/12",
        status: 404,
        body: {},
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=1191613&lineID=12&programID=35&imageIndex=1",
        status: 404,
        body: {},
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1191615/14",
        status: 404,
        body: {},
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=1191615&lineID=14&programID=35&imageIndex=1",
        status: 404,
        body: {},
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1191616/15",
        status: 404,
        body: {},
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=1191616&lineID=15&programID=35&imageIndex=1",
        status: 404,
        body: {},
      }),
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    // Zero enrichment requests for duplicate or invalid-VIN rows (4 base + 3*2 enrichment = 10).
    expect(result.requestsServed).toBe(10);
    expect(result.vehicles).toHaveLength(3);
    expect(result.rejectedDetails).toHaveLength(1);
    expect(result.rejectedDetails[0]?.reason).toBe("Invalid VIN.");
    const first = result.vehicles.find((v) => v.vehicle.vin === "2HNYD18866H537719")?.vehicle;
    const second = result.vehicles.find((v) => v.vehicle.vin === "1HGCM82633A004352")?.vehicle;
    expect(first).toMatchObject({
      vin: "2HNYD18866H537719",
      row: "304",
      availableDate: null,
      color: "Silver",
      trim: "Base",
      engine: "2.4L I4",
      transmission: "Automatic",
      imageUrl: null,
    });
    expect(second?.availableDate).toBeNull();
  });

  test("accepts dormant empty yard when prior is empty, but holds previously-populated yard if Make/OnYard returns empty", async () => {
    const emptyRecording = makeRecording([
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [],
      }),
    ]);

    const dormantRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: emptyRecording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(dormantRes.finalOutcome)).toBe(true);
    expect(dormantRes.requestsServed).toBe(2);

    if (ChunkRunOutcome.$is("Complete")(dormantRes.finalOutcome)) {
      expect(dormantRes.finalOutcome.outcomes).toHaveLength(1);
      const outcome = dormantRes.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.observedCount).toBe(0);
        expect(outcome.yard.name).toBe("Pull-A-Part - Atlanta South");
      }
    }

    const populatedPrior: PriorRunSnapshot = {
      priorCountsByYard: new Map([["3", 500]]),
      priorVehiclesByYard: new Map([["3", [makePriorVehicle()]]]),
    };

    const heldRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: emptyRecording,
        priorState: populatedPrior,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(heldRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(heldRes.finalOutcome)) {
      const outcome = heldRes.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unreadable-opening");
      }
    }
  });

  test("publishes cars with search fields, fetched detail, and prior enrichment on detail/image 503 failure", async () => {
    const newCarDetailFail = makeRawVehicle({
      ticketID: 1001,
      lineID: 1,
      vin: "2HNYD18866H537719",
      extendedInfo: {
        exteriorColor: "red",
        trim: "Sport",
        engineDescription: "3.5L V6",
        transmissionDescription: "Automatic",
      },
    });

    const refreshCarDetailFail = makeRawVehicle({
      ticketID: 1002,
      lineID: 2,
      vin: "1HGCM82633A004352",
    });

    const refreshCarImageFail = makeRawVehicle({
      ticketID: 1003,
      lineID: 3,
      vin: "1G1ZB5ST0LF900001",
    });

    const newCarImageFail = makeRawVehicle({
      ticketID: 1004,
      lineID: 4,
      vin: "JH4KA7650NC003110",
    });

    // Pick an epoch day where refreshCarDetailFail and refreshCarImageFail both refresh,
    // or use a different prior ticket only for new cars; here we find a day for each refresh VIN
    // by testing them in the same run using refresh-day check or distinct runs:
    // Actually, force refresh on refreshCarDetailFail by finding its refresh day and verifying
    // both refresh cars via matching prior stockNumber when they refresh.
    const refreshDay = findEpochDayFor(refreshCarDetailFail.vin, true);
    const refreshDayImg = findEpochDayFor(refreshCarImageFail.vin, true);

    const buildDetailFailPages = (): RecordedPageEntry[] => [
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [
          {
            locationID: 3,
            exact: [newCarDetailFail, refreshCarDetailFail, newCarImageFail],
            other: [],
            inventory: null,
          },
        ],
      }),
      // Car 1 (brand new): detail returns 503 x3; retrieveimage must NOT be called.
      ...Array.from({ length: 3 }, () =>
        jsonEntry({
          url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1001/1",
          status: 503,
          body: { error: "unavailable" },
        }),
      ),
      // Car 2 (refresh day with prior): detail returns 503 x3; retrieveimage must NOT be called.
      ...Array.from({ length: 3 }, () =>
        jsonEntry({
          url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1002/2",
          status: 503,
          body: { error: "unavailable" },
        }),
      ),
      // Car 4 (brand new): detail succeeds, image returns 503 x3.
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1004/4",
        body: {
          trim: "LX",
          engineBlock: "I",
          engineCylinders: 4,
          engineSize: 2.4,
          transType: "A",
          transSpeeds: 5,
          color: "WHITE",
        },
      }),
      ...Array.from({ length: 3 }, () =>
        jsonEntry({
          url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=1004&lineID=4&programID=35&imageIndex=1",
          status: 503,
          body: { error: "image unavailable" },
        }),
      ),
    ];

    const priorForDetailFail = makePriorVehicle({
      vin: refreshCarDetailFail.vin,
      stockNumber: "1002",
      color: "Silver",
      imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/prior-1002.png",
      engine: "2.4L I4",
      trim: "EX",
      transmission: "5-Speed Manual",
    });

    const res1 = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: makeRecording(buildDetailFailPages()),
        priorState: {
          priorCountsByYard: new Map([["3", 1]]),
          priorVehiclesByYard: new Map([["3", [priorForDetailFail]]]),
        },
        baseTimeMs: refreshDay * 86_400_000 + 3_600_000,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res1.finalOutcome)).toBe(true);
    expect(res1.vehicles).toHaveLength(3);
    expect(res1.rejectedDetails).toEqual([]);

    const publishedNewDetail = res1.vehicles.find(
      (v) => v.vehicle.vin === newCarDetailFail.vin,
    )?.vehicle;

    expect(publishedNewDetail).toMatchObject({
      color: "Red",
      trim: "Sport",
      engine: "3.5L V6",
      transmission: "Automatic",
      imageUrl: null,
    });

    const publishedRefreshDetail = res1.vehicles.find(
      (v) => v.vehicle.vin === refreshCarDetailFail.vin,
    )?.vehicle;

    expect(publishedRefreshDetail).toMatchObject({
      color: "Silver",
      imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/prior-1002.png",
      engine: "2.4L I4",
      trim: "EX",
      transmission: "5-Speed Manual",
    });

    const publishedNewImage = res1.vehicles.find(
      (v) => v.vehicle.vin === newCarImageFail.vin,
    )?.vehicle;

    expect(publishedNewImage).toMatchObject({
      color: "White",
      trim: "LX",
      engine: "2.4L I4",
      transmission: "5-Speed Automatic",
      imageUrl: null,
    });

    // Refresh car where detail succeeds with fresh fields and image fails 503 x3:
    // publishes fresh detail + preserves prior photo.
    const priorForImageFail = makePriorVehicle({
      vin: refreshCarImageFail.vin,
      stockNumber: "1003",
      color: "Black",
      imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/prior-1003.png",
      engine: "2.0L I4",
      trim: "Base",
      transmission: "Automatic",
    });

    const res2 = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: makeRecording([
          jsonEntry({
            url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
            body: [makeLocation()],
          }),
          jsonEntry({
            url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
            body: [makeMake()],
          }),
          jsonEntry({
            url: "https://api.zippopotam.us/us/30288",
            body: makeZipGeo(),
          }),
          jsonEntry({
            method: "POST",
            url: "https://inventoryservice.pullapart.com/Vehicle/Search",
            requestBody: searchBody(3, 6),
            body: [{ locationID: 3, exact: [refreshCarImageFail], other: [], inventory: null }],
          }),
          jsonEntry({
            url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1003/3",
            body: {
              trim: "Updated Touring",
              engineBlock: "V",
              engineCylinders: 6,
              engineSize: 3.7,
              transType: "M",
              transSpeeds: 6,
              color: "BLUE",
            },
          }),
          ...Array.from({ length: 3 }, () =>
            jsonEntry({
              url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=1003&lineID=3&programID=35&imageIndex=1",
              status: 503,
              body: { error: "image down" },
            }),
          ),
        ]),
        priorState: {
          priorCountsByYard: new Map([["3", 1]]),
          priorVehiclesByYard: new Map([["3", [priorForImageFail]]]),
        },
        baseTimeMs: refreshDayImg * 86_400_000 + 3_600_000,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res2.finalOutcome)).toBe(true);
    expect(res2.vehicles).toHaveLength(1);
    expect(res2.vehicles[0]?.vehicle).toMatchObject({
      vin: refreshCarImageFail.vin,
      color: "Blue",
      trim: "Updated Touring",
      engine: "3.7L V6",
      transmission: "6-Speed Manual",
      imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/prior-1003.png",
    });
  });

  test("isolates yard-level search failure to that yard while accepting healthy yards", async () => {
    const yard3 = makeLocation({ locationID: 3, zipCode: "30288" });
    const yard4 = makeLocation({ locationID: 4, locationName: "Atlanta East", zipCode: "30058" });

    const recording = makeRecording([
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [yard3, yard4],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        status: 500,
        body: { error: "down" },
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        status: 500,
        body: { error: "down" },
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        status: 500,
        body: { error: "down" },
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=4",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30058",
        body: makeZipGeo("33.7100", "-84.1000"),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(4, 6),
        body: [
          {
            locationID: 4,
            exact: [makeRawVehicle({ locID: 4, locName: "Atlanta East" })],
            other: [],
            inventory: null,
          },
        ],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/4/1191613/12",
        status: 404,
        body: {},
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=4&ticketID=1191613&lineID=12&programID=35&imageIndex=1",
        status: 404,
        body: {},
      }),
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.vehicles).toHaveLength(1);
    expect(result.vehicles[0]?.vehicle.locationCode).toBe("4");

    if (ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      const y3 = result.finalOutcome.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("KeptYard")(o) ? o.code === "3" : false,
      );

      const y4 = result.finalOutcome.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code === "4" : false,
      );

      expect(y3 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(y3)).toBe(true);
      expect(y4 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(y4)).toBe(true);
    }
  });

  test("reports departed prior vehicles gone without keeping them", async () => {
    const departedVin = "1G1ZB5ST0LF900099";

    const recording = makeRecording([
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [{ locationID: 3, exact: [makeRawVehicle()], other: [], inventory: null }],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/1191613/12",
        status: 404,
        body: {},
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=1191613&lineID=12&programID=35&imageIndex=1",
        status: 404,
        body: {},
      }),
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording,
        priorState: {
          priorCountsByYard: new Map([["3", 1]]),
          priorVehiclesByYard: new Map([
            ["3", [makePriorVehicle({ vin: departedVin, stockNumber: "888888" })]],
          ]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.vehicles.map((v) => v.vehicle.vin)).toEqual(["2HNYD18866H537719"]);

    if (ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      const outcome = result.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.keptVehicles).toEqual([]);
      }
    }
  });

  test("trips per-host enrichment circuit breakers after 5 consecutive failures and publishes remaining cars", async () => {
    const makeVins = [
      "1HGCM82633A004351",
      "1HGCM82633A004352",
      "1HGCM82633A004353",
      "1HGCM82633A004354",
      "1HGCM82633A004355",
      "1HGCM82633A004356",
      "1HGCM82633A004357",
    ];

    const cars = makeVins.map((vin, idx) =>
      makeRawVehicle({ ticketID: 2001 + idx, lineID: idx + 1, vin }),
    );

    const sixthCar = cars[5];

    if (sixthCar === undefined) throw new Error("Expected sixth car");

    const sixthRefreshDay = findEpochDayFor(sixthCar.vin, true);

    // 1. Image host outage: 5 consecutive image 503s trip image circuit; cars 6 & 7 still get
    // healthy detail calls and make ZERO image requests, while car 6 preserves its prior photo.
    const imageOutagePages: RecordedPageEntry[] = [
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [{ locationID: 3, exact: cars, other: [], inventory: null }],
      }),
    ];

    for (const [idx, car] of cars.entries()) {
      imageOutagePages.push(
        jsonEntry({
          url: `https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/${car.ticketID}/${car.lineID}`,
          body: { trim: `Trim-${idx + 1}`, color: "BLUE" },
        }),
      );

      if (idx < 5) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          imageOutagePages.push(
            jsonEntry({
              url: `https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=${car.ticketID}&lineID=${car.lineID}&programID=35&imageIndex=1`,
              status: 503,
              body: { error: "image outage" },
            }),
          );
        }
      }
    }

    const imageOutageRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: makeRecording(imageOutagePages),
        priorState: {
          priorCountsByYard: new Map([["3", 1]]),
          priorVehiclesByYard: new Map([
            [
              "3",
              [
                makePriorVehicle({
                  vin: sixthCar.vin,
                  stockNumber: String(sixthCar.ticketID),
                  imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/prior-6.png",
                }),
              ],
            ],
          ]),
        },
        baseTimeMs: sixthRefreshDay * 86_400_000 + 3_600_000,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(imageOutageRes.finalOutcome)).toBe(true);
    // 4 base + 7 detail + 5*3 failed image = 26 requests (cars 6 & 7 skipped image host).
    expect(imageOutageRes.requestsServed).toBe(26);
    expect(imageOutageRes.vehicles).toHaveLength(7);

    const sixthPublished = imageOutageRes.vehicles.find(
      (v) => v.vehicle.vin === sixthCar.vin,
    )?.vehicle;

    expect(sixthPublished).toMatchObject({
      trim: "Trim-6",
      color: "Blue",
      imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/prior-6.png",
    });

    // 2. Detail host outage + subsequent image host outage (dual outage across 2 makes):
    // Cars 1..5 fail detail (trips detail circuit); cars 6..10 skip detail and fail image
    // (trips image circuit); remaining cars 11..12 and make 12 car 13 publish with 0 enrichment calls.
    const dualVins = [
      ...makeVins,
      "1HGCM82633A004358",
      "1HGCM82633A004359",
      "1HGCM82633A004360",
      "1HGCM82633A004361",
      "1HGCM82633A004362",
    ];

    const make6Cars = dualVins.map((vin, idx) =>
      makeRawVehicle({ ticketID: 3001 + idx, lineID: idx + 1, vin }),
    );

    const make12Car = makeRawVehicle({
      makeID: 12,
      makeName: "SUBARU",
      modelID: 99,
      modelName: "OUTBACK",
      ticketID: 3099,
      lineID: 1,
      vin: "4S4BSBNC2G3215403",
    });

    const dualOutagePages: RecordedPageEntry[] = [
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake(), makeMake({ makeID: 12, makeName: "SUBARU" })],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [{ locationID: 3, exact: make6Cars, other: [], inventory: null }],
      }),
    ];

    for (const car of make6Cars.slice(0, 5)) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        dualOutagePages.push(
          jsonEntry({
            url: `https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/${car.ticketID}/${car.lineID}`,
            status: 503,
            body: { error: "detail outage" },
          }),
        );
      }
    }

    for (const car of make6Cars.slice(5, 10)) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        dualOutagePages.push(
          jsonEntry({
            url: `https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=${car.ticketID}&lineID=${car.lineID}&programID=35&imageIndex=1`,
            status: 503,
            body: { error: "image outage" },
          }),
        );
      }
    }

    dualOutagePages.push(
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 12),
        body: [{ locationID: 3, exact: [make12Car], other: [], inventory: null }],
      }),
    );

    const dualOutageRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: makeRecording(dualOutagePages),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(dualOutageRes.finalOutcome)).toBe(true);
    // 5 base (loc, makes, zip, s:6, s:12) + 5*3 detail + 5*3 image = 35 requests total.
    expect(dualOutageRes.requestsServed).toBe(35);
    expect(dualOutageRes.vehicles).toHaveLength(13);
  });

  test("falls back on malformed detail/image bodies and accepts unknown extendedInfo shapes", async () => {
    const carMalformedDetailJson = makeRawVehicle({
      ticketID: 4001,
      lineID: 1,
      vin: "2HNYD18866H537719",
      extendedInfo: {
        color: 123,
        exteriorColor: " Green ",
        trim: { nested: true },
        engine: false,
        engineDescription: "2.0L I4",
        transmission: ["A"],
        transmissionDescription: "Manual",
      },
    });

    const carBadDetailSchema = makeRawVehicle({
      ticketID: 4002,
      lineID: 2,
      vin: "1HGCM82633A004352",
      extendedInfo: "not-an-object",
    });

    const carMalformedImage = makeRawVehicle({
      ticketID: 4003,
      lineID: 3,
      vin: "1G1ZB5ST0LF900001",
      extendedInfo: ["array-extended-info"],
    });

    const recording = makeRecording([
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [
          {
            locationID: 3,
            exact: [carMalformedDetailJson, carBadDetailSchema, carMalformedImage],
            other: [],
            inventory: null,
          },
        ],
      }),
      rawEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/4001/1",
        bodyText: "{not valid json",
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/4002/2",
        body: { trim: 999 },
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/4003/3",
        body: { color: "BLUE", trim: "SE" },
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=4003&lineID=3&programID=35&imageIndex=1",
        body: { unexpected: true },
      }),
    ]);

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(3);
    expect(res.rejectedDetails).toEqual([]);

    expect(
      res.vehicles.find((v) => v.vehicle.vin === carMalformedDetailJson.vin)?.vehicle,
    ).toMatchObject({
      color: "Green",
      trim: null,
      engine: "2.0L I4",
      transmission: "Manual",
      imageUrl: null,
    });

    expect(
      res.vehicles.find((v) => v.vehicle.vin === carBadDetailSchema.vin)?.vehicle,
    ).toMatchObject({
      color: null,
      trim: null,
      engine: null,
      transmission: null,
      imageUrl: null,
    });

    expect(
      res.vehicles.find((v) => v.vehicle.vin === carMalformedImage.vin)?.vehicle,
    ).toMatchObject({
      color: "Blue",
      trim: "SE",
      imageUrl: null,
    });
  });

  test("holds yard when search omits requested location group or returns zero rows for a listed make", async () => {
    const yard3 = makeLocation({ locationID: 3, zipCode: "30288" });
    const yard4 = makeLocation({ locationID: 4, locationName: "Atlanta East", zipCode: "30058" });

    const runWithYard3SearchBody = async (
      yard3SearchBody: readonly {
        readonly locationID: number;
        readonly exact: readonly RawVehicleFixture[];
        readonly other: readonly RawVehicleFixture[];
        readonly inventory: null;
      }[],
    ) =>
      Effect.runPromise(
        replayRecordedRun({
          definition: PULLAPART_SOURCE,
          recording: makeRecording([
            jsonEntry({
              url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
              body: [yard3, yard4],
            }),
            jsonEntry({
              url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
              body: [makeMake()],
            }),
            jsonEntry({
              url: "https://api.zippopotam.us/us/30288",
              body: makeZipGeo(),
            }),
            jsonEntry({
              method: "POST",
              url: "https://inventoryservice.pullapart.com/Vehicle/Search",
              requestBody: searchBody(3, 6),
              body: yard3SearchBody,
            }),
            jsonEntry({
              url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=4",
              body: [makeMake()],
            }),
            jsonEntry({
              url: "https://api.zippopotam.us/us/30058",
              body: makeZipGeo("33.7100", "-84.1000"),
            }),
            jsonEntry({
              method: "POST",
              url: "https://inventoryservice.pullapart.com/Vehicle/Search",
              requestBody: searchBody(4, 6),
              body: [
                {
                  locationID: 4,
                  exact: [makeRawVehicle({ locID: 4, locName: "Atlanta East" })],
                  other: [],
                  inventory: null,
                },
              ],
            }),
            jsonEntry({
              url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/4/1191613/12",
              status: 404,
              body: {},
            }),
            jsonEntry({
              url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=4&ticketID=1191613&lineID=12&programID=35&imageIndex=1",
              status: 404,
              body: {},
            }),
          ]),
        }),
      );

    // 1. Missing requested location group throws and isolates yard 3 as unreadable-opening.
    const missingGroupRes = await runWithYard3SearchBody([
      { locationID: 999, exact: [], other: [], inventory: null },
    ]);

    expect(ChunkRunOutcome.$is("Complete")(missingGroupRes.finalOutcome)).toBe(true);
    expect(missingGroupRes.vehicles.map((v) => v.vehicle.locationCode)).toEqual(["4"]);

    if (ChunkRunOutcome.$is("Complete")(missingGroupRes.finalOutcome)) {
      const y3 = missingGroupRes.finalOutcome.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("KeptYard")(o) ? o.code === "3" : false,
      );

      expect(y3 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(y3)).toBe(true);

      if (y3 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(y3)) {
        expect(y3.reason).toBe("unreadable-opening");
      }
    }

    // 2. Listed make returning zero rows emits transient-empty and holds yard 3.
    const zeroRowsRes = await runWithYard3SearchBody([
      { locationID: 3, exact: [], other: [], inventory: null },
    ]);

    expect(ChunkRunOutcome.$is("Complete")(zeroRowsRes.finalOutcome)).toBe(true);
    expect(zeroRowsRes.vehicles.map((v) => v.vehicle.locationCode)).toEqual(["4"]);

    if (ChunkRunOutcome.$is("Complete")(zeroRowsRes.finalOutcome)) {
      const y3 = zeroRowsRes.finalOutcome.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("KeptYard")(o) ? o.code === "3" : false,
      );

      expect(y3 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(y3)).toBe(true);

      if (y3 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(y3)) {
        expect(y3.reason).toBe("unreadable-opening");
      }
    }
  });

  test("handles 429 deferral, 403 yard hold vs detail fallback, and multi-chunk cursor resume", async () => {
    const yard3 = makeLocation({ locationID: 3, zipCode: "30288" });
    const yard4 = makeLocation({ locationID: 4, locationName: "Atlanta East", zipCode: "30058" });

    const carA = makeRawVehicle({ locID: 4, locName: "Atlanta East", ticketID: 5001, lineID: 1 });

    const carB = makeRawVehicle({
      locID: 4,
      locName: "Atlanta East",
      ticketID: 5002,
      lineID: 2,
      vin: "1HGCM82633A004352",
    });

    const pages: RecordedPageEntry[] = [
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [yard3, yard4],
      }),
      // Yard 3 gets 403 on Make/OnYard -> held as transport-blocked without retries.
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        status: 403,
        body: { error: "forbidden" },
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=4",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30058",
        body: makeZipGeo("33.7100", "-84.1000"),
      }),
      // Yard 4 Vehicle/Search gets 429 (>60s Retry-After -> cross-chunk Defer), then succeeds.
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(4, 6),
        status: 429,
        headers: { "retry-after": "120" },
        body: { error: "rate limited" },
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(4, 6),
        body: [{ locationID: 4, exact: [carA, carB], other: [], inventory: null }],
      }),
      // Car A detail gets 429 x3 so attempt 3 invokes onPageFailure(rateLimited=true) -> must defer,
      // not fall back or drop detail; attempt 4 succeeds.
      ...Array.from({ length: 3 }, () =>
        jsonEntry({
          url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/4/5001/1",
          status: 429,
          headers: { "retry-after": "120" },
          body: { error: "rate limited" },
        }),
      ),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/4/5001/1",
        body: { color: "BLACK", trim: "Touring" },
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=4&ticketID=5001&lineID=1&programID=35&imageIndex=1",
        body: {
          webPath: "https://papimages.blob.core.windows.net/carinventory/4/5001.png",
          filePath: "",
        },
      }),
      // Car B detail gets 403 -> falls back to publishing car without holding yard 4.
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/4/5002/2",
        status: 403,
        body: { error: "forbidden" },
      }),
    ];

    // Force multi-chunk resume (2 pages per chunk) across GetLocations -> Search -> Detail -> Image.
    const smallChunkSource = {
      ...PULLAPART_SOURCE,
      site: {
        ...PULLAPART_SOURCE.site,
        limits: {
          ...PULLAPART_SOURCE.site.limits,
          maxPagesPerChunk: {
            value: 2,
            reason: "Test multi-chunk cursor resume across Pull-A-Part enrichment boundaries.",
          },
        },
      },
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: smallChunkSource,
        recording: makeRecording(pages),
        maxTransientAdvances: 5,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.chunksExecuted).toBeGreaterThan(3);
    expect(res.deferCount).toBe(4);
    expect(res.vehicles).toHaveLength(2);
    expect(res.vehicles.find((v) => v.vehicle.vin === carA.vin)?.vehicle).toMatchObject({
      color: "Black",
      trim: "Touring",
      imageUrl: "https://papimages.blob.core.windows.net/carinventory/4/5001.png",
    });
    expect(res.vehicles.find((v) => v.vehicle.vin === carB.vin)?.vehicle).toMatchObject({
      vin: carB.vin,
      imageUrl: null,
    });

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const y3 = res.finalOutcome.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("KeptYard")(o) ? o.code === "3" : false,
      );

      expect(y3 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(y3)).toBe(true);

      if (y3 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(y3)) {
        expect(y3.reason).toBe("transport-blocked");
      }
    }
  });

  test("rejects redirects and empty GetLocations", async () => {
    // Empty GetLocations fails cleanly.
    const emptyLocRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: makeRecording([
          jsonEntry({
            url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
            body: [],
          }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(emptyLocRes.finalOutcome)).toBe(true);

    // Redirect on GetLocations is blocked (followRedirects: false).
    const redirectRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording: makeRecording([
          jsonEntry({
            url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
            status: 302,
            headers: { location: "https://evil.example/redirect" },
            body: {},
          }),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(redirectRes.finalOutcome)).toBe(false);
  });

  test("matches lowercase search VIN against uppercase prior VIN and hashes raw trimmed VIN for refresh cohort", async () => {
    const rawLowerVin = "1G1AD5f52A7149231";
    const dec28EpochDay = Math.floor(Date.UTC(2026, 11, 28) / 86_400_000);

    // On Dec 28, raw mixed-case VIN is NOT in the refresh cohort, whereas uppercased VIN IS.
    expect(shouldRefreshPullapartEnrichment(rawLowerVin, dec28EpochDay)).toBe(false);
    expect(shouldRefreshPullapartEnrichment(rawLowerVin.toUpperCase(), dec28EpochDay)).toBe(true);

    const recording = makeRecording([
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [
          {
            locationID: 3,
            exact: [makeRawVehicle({ vin: rawLowerVin, modelYear: 2010 })],
            other: [],
            inventory: null,
          },
        ],
      }),
    ]);

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording,
        priorState: {
          priorCountsByYard: new Map([["3", 1]]),
          priorVehiclesByYard: new Map([
            [
              "3",
              [
                makePriorVehicle({
                  vin: rawLowerVin.toUpperCase(),
                  year: 2010,
                  color: "Red",
                }),
              ],
            ],
          ]),
        },
        baseTimeMs: dec28EpochDay * 86_400_000 + 6 * 3_600_000,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(4);
    expect(res.vehicles[0]?.vehicle.vin).toBe("1G1AD5F52A7149231");
    expect(res.vehicles[0]?.vehicle.color).toBe("Red");
  });

  test("does not stall later healthy yards when an earlier yard is held mid-enrichment without onPageFailure", async () => {
    const yard3 = makeLocation({ locationID: 3, zipCode: "30288" });
    const yard4 = makeLocation({ locationID: 4, locationName: "Atlanta East", zipCode: "30058" });

    const y3Car1 = makeRawVehicle({
      locID: 3,
      ticketID: 7001,
      lineID: 1,
      vin: "2HNYD18866H537719",
    });

    const y3Car2 = makeRawVehicle({
      locID: 3,
      ticketID: 7002,
      lineID: 2,
      vin: "1HGCM82633A004352",
    });

    const y4Car1 = makeRawVehicle({
      locID: 4,
      locName: "Atlanta East",
      ticketID: 8001,
      lineID: 1,
      vin: "1G1ZB5ST0LF900001",
    });

    const y4Car2 = makeRawVehicle({
      locID: 4,
      locName: "Atlanta East",
      ticketID: 8002,
      lineID: 2,
      vin: "JH4KA7650NC003110",
    });

    const recording = makeRecording([
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [yard3, yard4],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [{ locationID: 3, exact: [y3Car1, y3Car2], other: [], inventory: null }],
      }),
      // Yard 3 car 1 detail returns stale cached HIT twice (Age > 43200s): engine holds yard 3
      // directly via isolateFailedPage without calling onPageFailure, leaving active/queue set.
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/7001/1",
        headers: { "cf-cache-status": "HIT", age: "50000" },
        body: { color: "BLACK" },
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/7001/1",
        headers: { "cf-cache-status": "HIT", age: "50000" },
        body: { color: "BLACK" },
      }),
      // Healthy Yard 4 must reset active/queue and enrich + publish both of its cars.
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=4",
        body: [makeMake()],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30058",
        body: makeZipGeo("33.7100", "-84.1000"),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(4, 6),
        body: [{ locationID: 4, exact: [y4Car1, y4Car2], other: [], inventory: null }],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/4/8001/1",
        body: { color: "BLUE", trim: "LT" },
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=4&ticketID=8001&lineID=1&programID=35&imageIndex=1",
        body: {
          webPath: "https://papimages.blob.core.windows.net/carinventory/4/8001.png",
          filePath: "",
        },
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/4/8002/2",
        body: { color: "WHITE", trim: "EX" },
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=4&ticketID=8002&lineID=2&programID=35&imageIndex=1",
        body: {
          webPath: "https://papimages.blob.core.windows.net/carinventory/4/8002.png",
          filePath: "",
        },
      }),
    ]);

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual([y4Car1.vin, y4Car2.vin].sort());

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const y3 = res.finalOutcome.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("KeptYard")(o) ? o.code === "3" : false,
      );

      const y4 = res.finalOutcome.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code === "4" : false,
      );

      expect(y3 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(y3)).toBe(true);
      expect(y4 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(y4)).toBe(true);

      if (y4 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(y4)) {
        expect(y4.observedCount).toBe(2);
      }
    }
  });

  test("does not collide or drop cars when the same row appears in two make searches", async () => {
    const sharedRow = makeRawVehicle({
      locID: 3,
      makeID: 6,
      makeName: "ACURA",
      modelID: 10,
      modelName: "MDX",
      ticketID: 6001,
      lineID: 1,
      vin: "2HNYD18866H537719",
    });

    const secondCar = makeRawVehicle({
      locID: 3,
      makeID: 12,
      makeName: "SUBARU",
      modelID: 99,
      modelName: "OUTBACK",
      ticketID: 6002,
      lineID: 2,
      vin: "4S4BSBNC2G3215403",
    });

    const recording = makeRecording([
      jsonEntry({
        url: "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
        body: [makeLocation()],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/Make/OnYard?locations=3",
        body: [makeMake(), makeMake({ makeID: 12, makeName: "SUBARU" })],
      }),
      jsonEntry({
        url: "https://api.zippopotam.us/us/30288",
        body: makeZipGeo(),
      }),
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 6),
        body: [{ locationID: 3, exact: [sharedRow], other: [], inventory: null }],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/6001/1",
        body: { color: "BLACK", trim: "Touring" },
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=6001&lineID=1&programID=35&imageIndex=1",
        body: {
          webPath: "https://papimages.blob.core.windows.net/carinventory/3/6001.png",
          filePath: "",
        },
      }),
      // Make 12 search returns the exact same sharedRow (makeID=6) ahead of secondCar.
      jsonEntry({
        method: "POST",
        url: "https://inventoryservice.pullapart.com/Vehicle/Search",
        requestBody: searchBody(3, 12),
        body: [{ locationID: 3, exact: [sharedRow, secondCar], other: [], inventory: null }],
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/6001/1",
        body: { color: "BLACK", trim: "Touring" },
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=6001&lineID=1&programID=35&imageIndex=1",
        body: {
          webPath: "https://papimages.blob.core.windows.net/carinventory/3/6001.png",
          filePath: "",
        },
      }),
      jsonEntry({
        url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/6002/2",
        body: { color: "SILVER", trim: "Limited" },
      }),
      jsonEntry({
        url: "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=6002&lineID=2&programID=35&imageIndex=1",
        body: {
          webPath: "https://papimages.blob.core.windows.net/carinventory/3/6002.png",
          filePath: "",
        },
      }),
    ]);

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLAPART_SOURCE,
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
      [sharedRow.vin, secondCar.vin].sort(),
    );
    expect(res.vehicles.find((v) => v.vehicle.vin === secondCar.vin)?.vehicle).toMatchObject({
      color: "Silver",
      trim: "Limited",
      imageUrl: "https://papimages.blob.core.windows.net/carinventory/3/6002.png",
    });
  });
});
