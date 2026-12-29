import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import type { CensusVehicle, IngestionDay, JsonValue } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { ROW52_SOURCE, createRow52Source } from "./row52.ts";

const DAY: IngestionDay = "2026-12-28";
const API_BASE = "https://api.row52.com";
const LOCATION_PATH = "/odata/Locations/Row52.Search(postalCode='null', distance=0)";

// Captured from /odata/Vehicles on 2026-12-09 (yard 39, id 7902037).
const NULL_VIN_FIXTURE: JsonValue = {
  id: 7902037,
  vin: null,
  modelId: null,
  year: 0,
  locationId: 39,
  row: "0",
  slot: null,
  barCodeNumber: "B8275705",
  dateAdded: "2026-06-26T20:00:27.9870702Z",
  creationDate: "2026-06-26T20:00:27.9870702Z",
  lastModificationDate: "2026-06-26T20:00:27.9870702Z",
  isActive: true,
  isVisible: true,
  defaultImage: 0,
  color: null,
  engine: null,
  trim: null,
  transmission: null,
  model: null,
  images: [
    {
      id: 6299089,
      fileName: "Picture of Vehicle_00PUq00000X4DOhMAN.JPG",
      resourceUrl: "https://cdn.row52.com/images/",
      vehicleId: 7902037,
      size1: "2987ddce-6c12-4b2a-bdc1-7b4517bf90b7",
      size2: "66e4a7be-d199-46f7-b8d6-dfa960d41dbe",
      size3: "4138d430-1dac-4258-b594-62b246c89465",
      size4: "eea713b7-8b40-4989-8734-f2fc793bc9cb",
      original: "45e57ff7-e4a8-47ba-91af-01e5fc993ec5",
      extension: ".JPG",
      caption: null,
      sortOrder: 0,
      isActive: true,
      isVisible: true,
    },
  ],
};

type Row52ImageFixture = {
  readonly id: number;
  readonly fileName: string;
  readonly resourceUrl: string;
  readonly vehicleId: number;
  readonly size1: string;
  readonly size2: string;
  readonly size3: string;
  readonly size4: string;
  readonly original: string;
  readonly extension: string;
  readonly caption: string | null;
  readonly sortOrder: number;
  readonly isActive: boolean;
  readonly isVisible: boolean;
};

function makeLocationRecord(
  locationId: number,
  overrides?: Partial<{
    readonly name: string;
    readonly code: string;
    readonly address1: string;
    readonly address2: string | null;
    readonly state: string;
    readonly stateAbbreviation: string | null;
    readonly city: string;
    readonly zipCode: string;
    readonly phone: string | null;
    readonly latitude: number;
    readonly longitude: number;
    readonly webUrl: string | null;
    readonly partsPricingUrl: string | null;
    readonly isParticipating: boolean;
    readonly isPublishable: boolean;
  }>,
) {
  return {
    locationId,
    name: overrides?.name ?? `PICK-n-PULL Yard ${locationId}`,
    code: overrides?.code ?? String(locationId),
    address1: overrides?.address1 ?? "123 Main St",
    address2: overrides?.address2 ?? null,
    state: overrides?.state ?? "California",
    stateAbbreviation:
      overrides?.stateAbbreviation !== undefined ? overrides.stateAbbreviation : "CA",
    hours: "9-5",
    phone: overrides?.phone !== undefined ? overrides.phone : "(916) 555-0100",
    city: overrides?.city ?? "Sacramento",
    zipCode: overrides?.zipCode ?? "95843",
    latitude: overrides?.latitude ?? 38.71962,
    longitude: overrides?.longitude ?? -121.32558,
    webUrl:
      overrides?.webUrl !== undefined
        ? overrides.webUrl
        : `https://picknpull.com/locations/${locationId}/detail`,
    logoUrl: null,
    partsPricingUrl:
      overrides?.partsPricingUrl !== undefined
        ? overrides.partsPricingUrl
        : `http://www.picknpull.com/part_pricing.aspx?LocationID=${locationId}`,
    isParticipating: overrides?.isParticipating ?? true,
    isPublishable: overrides?.isPublishable ?? true,
  };
}

function makeVehicleRecord(
  id: number,
  locationId: number,
  overrides?: Partial<{
    readonly vin: string | null;
    readonly year: number;
    readonly make: string;
    readonly model: string;
    readonly omitModel: boolean;
    readonly color: string | null;
    readonly row: string;
    readonly slot: string | null;
    readonly barCodeNumber: string;
    readonly dateAdded: string;
    readonly engine: string | null;
    readonly trim: string | null;
    readonly transmission: string | null;
    readonly images: readonly Row52ImageFixture[];
  }>,
) {
  return {
    id,
    vin: overrides?.vin !== undefined ? overrides.vin : "2MEFM75W4XX703938",
    modelId: overrides?.omitModel ? null : 10,
    year: overrides?.year ?? 1999,
    locationId,
    row: overrides?.row ?? "14",
    slot: overrides?.slot !== undefined ? overrides.slot : "A2",
    barCodeNumber: overrides?.barCodeNumber ?? `B${8000000 + id}`,
    dateAdded: overrides?.dateAdded ?? "2026-12-27T12:00:00Z",
    creationDate: "2026-12-27T12:00:00Z",
    lastModificationDate: "2026-12-27T12:00:00Z",
    isActive: true,
    isVisible: true,
    defaultImage: 0,
    color: overrides?.color !== undefined ? overrides.color : "blk",
    engine: overrides?.engine !== undefined ? overrides.engine : "4.6L V8",
    trim: overrides?.trim !== undefined ? overrides.trim : "LS",
    transmission: overrides?.transmission !== undefined ? overrides.transmission : "Automatic",
    model: overrides?.omitModel
      ? null
      : {
          id: 10,
          name: overrides?.model ?? "Grand Marquis",
          makeId: 183,
          make: {
            id: 183,
            name: overrides?.make ?? "Mercury",
          },
        },
    location: {
      id: locationId,
      accountId: "stale",
      name: "Stale Expanded Location",
      code: "STALE",
      address1: "Stale St",
      address2: null,
      city: "Stale City",
      zipCode: "00000",
      stateId: 28,
      phone: null,
      hours: "stale",
      latitude: 0,
      longitude: 0,
      isActive: false,
      isVisible: false,
      isParticipating: false,
      webUrl: null,
      logoUrl: null,
      partsPricingUrl: "https://stale.example/prices",
      state: { id: 28, name: "Missouri", abbreviation: "MO", countryId: 234 },
    },
    images: overrides?.images ?? [
      {
        id: 1,
        fileName: "hidden.jpg",
        resourceUrl: "https://cdn.row52.com/images/",
        vehicleId: id,
        size1: "hidden-guid",
        size2: "s2",
        size3: "s3",
        size4: "s4",
        original: "orig",
        extension: ".JPG",
        caption: null,
        sortOrder: 0,
        isActive: false,
        isVisible: true,
      },
      {
        id: 2,
        fileName: "good.jpg",
        resourceUrl: "",
        vehicleId: id,
        size1: "good-guid",
        size2: "s2",
        size3: "s3",
        size4: "s4",
        original: "orig",
        extension: "",
        caption: null,
        sortOrder: 1,
        isActive: true,
        isVisible: true,
      },
    ],
  };
}

function makeVin(n: number): string {
  return `1HGCM82633A${String(n).padStart(6, "0")}`;
}

function locationUrl(skip: number): string {
  const count = skip === 0 ? "&$count=true" : "";

  return `${API_BASE}${LOCATION_PATH}?$filter=isPublishable eq true&$orderby=name asc${count}&$top=100&$skip=${skip}`;
}

function vehicleUrl(locationIds: readonly number[], skip: number): string {
  const filter = `isActive eq true and (${locationIds.map((id) => `locationId eq ${id}`).join(" or ")})`;

  const params = new URLSearchParams({
    $filter: filter,
    $expand: "model($expand=make),location($expand=state),images",
    $orderby: "dateAdded desc",
    $top: "1000",
    $skip: String(skip),
    $count: "true",
  });

  return `${API_BASE}/odata/Vehicles?${params.toString()}`;
}

function makeJsonPage(url: string, payload: JsonValue, status = 200): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "row52",
      day: DAY,
      runId: "row52-unit-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": "application/json; odata.metadata=minimal; charset=utf-8" },
      },
    },
    bodyText: JSON.stringify(payload),
  };
}

function makeRecording(pages: readonly RecordedPageEntry[]): RecordedRun {
  return {
    source: "row52",
    day: DAY,
    runId: "row52-unit-test",
    pages,
  };
}

describe("Row52 unified-engine source", () => {
  test("declares valid site limits and discovered yard roster", async () => {
    expect(ROW52_SOURCE.source).toBe("row52");
    expect(ROW52_SOURCE.yards.kind).toBe("discovered");
    expect(ROW52_SOURCE.site.transport).toBe("http");

    const resolved = await Effect.runPromise(
      EngineLimits.resolve(ROW52_SOURCE.site.limits, ROW52_SOURCE.site.sharedOriginGroup),
    );

    expect(resolved.spacingMs).toBe(200);
    expect(resolved.maxBodyBytes).toBe(8 * 1024 * 1024);
    expect(resolved.requestTimeoutMs).toBe(30_000);
  });

  test("excludes location 83 and non-participating yards, recovers check-digit-verified I/O/Q VINs, and maps all vehicle fields", async () => {
    const locations = [
      makeLocationRecord(39, {
        name: "PICK-n-PULL Antelope",
        address1: "8640 Antelope North Road",
        address2: "Suite B",
        city: "Antelope",
        state: "CA",
        stateAbbreviation: null,
        zipCode: "95843",
        phone: "9167214040",
        latitude: 38.71962,
        longitude: -121.32558,
        webUrl: "https://independent-yard.example/",
        partsPricingUrl: "http://www.picknpull.com/part_pricing.aspx?LocationID=111",
      }),
      makeLocationRecord(83, {
        name: "PICK-n-PULL Tallahassee",
        state: "FL",
        stateAbbreviation: null,
      }),
      makeLocationRecord(74, { name: "Non Participating", isParticipating: false }),
      makeLocationRecord(95, {
        name: "PICK-n-PULL Calgary",
        city: "Calgary",
        state: "AB",
        stateAbbreviation: null,
        webUrl: "https://shared-chain.example/",
        partsPricingUrl: null,
      }),
      makeLocationRecord(96, {
        name: "PICK-n-PULL Edmonton",
        city: "Edmonton",
        state: "AB",
        stateAbbreviation: null,
        webUrl: "https://shared-chain.example/",
        latitude: 0,
        longitude: 0,
      }),
      makeLocationRecord(97, {
        name: "PICK-n-PULL Shared Root",
        webUrl: "https://www.picknpull.com/",
      }),
    ];

    const vehicle39 = makeVehicleRecord(101, 39);

    // Add 10 additional valid cars in yard 39 so 4 rejected rows stay under the 30% guard.
    const extraValid39 = Array.from({ length: 10 }, (_, idx) =>
      makeVehicleRecord(200 + idx, 39, {
        vin: `1FAFP404X1F1928${String(10 + idx)}`,
      }),
    );

    const vehicle95 = makeVehicleRecord(102, 95, {
      vin: "1HGCM82633A004352",
      year: 2003,
      make: "honda",
      model: "Accord",
      color: "unknown",
      row: "",
      slot: null,
      barCodeNumber: "",
      dateAdded: "",
      engine: null,
      trim: null,
      transmission: null,
      images: [],
    });

    const pre1981Vehicle = makeVehicleRecord(103, 95, {
      vin: "W80DVEC8987",
      year: 1979,
      make: "Ford",
      model: "W8000",
    });

    // Vehicle belonging to excluded location 83 should be ignored even if returned.
    const leakedExcluded = makeVehicleRecord(104, 83, { vin: "5TBBT54178S460872" });

    // Recoverable I/O/Q typo (O->0 passes ISO 3779 check digit); detailsUrl keeps raw Row52 VIN.
    const recoverableTypo = makeVehicleRecord(105, 39, {
      vin: "3FA6POHD6JR281791",
      year: 2018,
      make: "Ford",
      model: "Fusion",
    });

    // Unrecoverable I/O/Q typo (Q->0 still fails ISO 3779 check digit) and RND placeholder reject cleanly.
    const unrecoverableTypo = makeVehicleRecord(106, 39, {
      vin: "1FTDX18WWVKD3Q193",
      year: 1997,
      make: "Ford",
      model: "F150",
    });

    const rndPlaceholder = makeVehicleRecord(107, 39, {
      vin: "RNDj8wMGTVZ47NJrizBTmrtvc",
      year: 1979,
    });

    const missingModel = makeVehicleRecord(108, 39, {
      vin: "1FAFP404X1F192837",
      omitModel: true,
    });

    const value = [
      vehicle39,
      ...extraValid39,
      vehicle95,
      pre1981Vehicle,
      leakedExcluded,
      NULL_VIN_FIXTURE,
      recoverableTypo,
      unrecoverableTypo,
      rndPlaceholder,
      missingModel,
    ];

    const pages = [
      makeJsonPage(locationUrl(0), {
        "@odata.context": "https://api.row52.com/odata/$metadata#Locations",
        "@odata.count": locations.length,
        value: locations,
      }),
      makeJsonPage(vehicleUrl([39, 95, 96, 97], 0), {
        "@odata.context": "https://api.row52.com/odata/$metadata#Vehicles",
        "@odata.count": value.length,
        value,
      }),
    ];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording(pages),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    expect(result.requestsServed).toBe(2);
    expect(result.finalOutcome.outcomes).toHaveLength(4);

    const byCode = new Map(
      result.finalOutcome.outcomes.flatMap((o) =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o) ? [[o.yard.code, o] as const] : [],
      ),
    );

    expect([...byCode.keys()].sort()).toEqual(["39", "95", "96", "97"]);
    expect(byCode.get("39")?.yard).toMatchObject({
      code: "39",
      name: "PICK-n-PULL Antelope",
      address: "8640 Antelope North Road, Suite B",
      city: "Antelope",
      state: "CA",
      stateName: "California",
      postalCode: "95843",
      phone: "9167214040",
      lat: 38.71962,
      lng: -121.32558,
      websiteUrl: "https://independent-yard.example/",
      service: { kind: "self_service" },
    });
    expect(byCode.get("95")?.yard.websiteUrl).toBeNull();
    expect(byCode.get("95")?.yard.state).toBe("AB");
    expect(byCode.get("95")?.yard.stateName).toBe("Alberta");
    expect(byCode.get("96")?.yard.websiteUrl).toBeNull();
    expect(byCode.get("96")?.yard.lat).toBeNull();
    expect(byCode.get("96")?.yard.lng).toBeNull();
    expect(byCode.get("96")?.observedCount).toBe(0);
    expect(byCode.get("97")?.yard.websiteUrl).toBeNull();
    expect(byCode.get("97")?.observedCount).toBe(0);

    expect(result.vehicles).toHaveLength(14);
    // 4 rejected rows: NULL_VIN_FIXTURE, unrecoverableTypo, rndPlaceholder, missingModel.
    expect(result.rejectedDetails).toHaveLength(4);

    const repaired = result.vehicles.find((e) => e.vehicle.vin === "3FA6P0HD6JR281791")?.vehicle;
    expect(repaired).toMatchObject({
      vin: "3FA6P0HD6JR281791",
      year: 2018,
      make: "Ford",
      model: "Fusion",
      detailsUrl: "https://row52.com/Vehicle/Index/3FA6POHD6JR281791",
    });

    const v39 = result.vehicles.find((e) => e.vehicle.vin === "2MEFM75W4XX703938")?.vehicle;
    expect(v39).toEqual({
      source: "row52",
      vin: "2MEFM75W4XX703938",
      year: 1999,
      make: "Mercury",
      model: "Grand Marquis",
      color: "Black",
      stockNumber: "B8000101",
      imageUrl: "https://cdn.row52.com/images/good-guid.JPG",
      availableDate: "2026-12-27T12:00:00Z",
      locationCode: "39",
      locationName: "PICK-n-PULL Antelope",
      locationCity: "Antelope",
      state: "California",
      stateAbbr: "CA",
      lat: 38.71962,
      lng: -121.32558,
      section: null,
      row: "14",
      space: "A2",
      detailsUrl: "https://row52.com/Vehicle/Index/2MEFM75W4XX703938",
      partsUrl: "http://www.picknpull.com/part_pricing.aspx?LocationID=111",
      pricesUrl: "http://www.picknpull.com/part_pricing.aspx?LocationID=111",
      engine: "4.6L V8",
      trim: "LS",
      transmission: "Automatic",
    });

    const v95 = result.vehicles.find((e) => e.vehicle.vin === "1HGCM82633A004352")?.vehicle;
    expect(v95).toMatchObject({
      make: "Honda",
      model: "Accord",
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      row: null,
      space: null,
      partsUrl: "",
      pricesUrl: "",
      state: "Alberta",
      stateAbbr: "AB",
    });

    const vPre81 = result.vehicles.find((e) => e.vehicle.vin === "W80DVEC8987")?.vehicle;
    expect(vPre81).toMatchObject({
      vin: "W80DVEC8987",
      year: 1979,
      make: "Ford",
      model: "W8000",
    });
  });

  test("paginates directory pages and chunks >19 yards into 19-yard OData groups with multi-page vehicle pagination", async () => {
    const firstHundred = Array.from({ length: 100 }, (_, i) =>
      makeLocationRecord(i + 1, {
        isParticipating: i < 20,
      }),
    );

    const secondPage = [makeLocationRecord(101, { isParticipating: true })];

    const group0Ids = Array.from({ length: 19 }, (_, i) => i + 1);
    const group1Ids = [20, 101];

    const group0Page0 = Array.from({ length: 1000 }, (_, i) =>
      makeVehicleRecord(i + 1, group0Ids[i % group0Ids.length] ?? 1, { vin: makeVin(i + 1) }),
    );

    const group0Page1 = [makeVehicleRecord(1001, 1, { vin: makeVin(1001) })];

    const group1Page0 = [
      makeVehicleRecord(2001, 20, { vin: makeVin(2001) }),
      makeVehicleRecord(2002, 101, { vin: makeVin(2002) }),
    ];

    const pages = [
      makeJsonPage(locationUrl(0), {
        "@odata.context": "locations",
        "@odata.count": 101,
        value: firstHundred,
      }),
      makeJsonPage(locationUrl(100), {
        "@odata.context": "locations",
        value: secondPage,
      }),
      makeJsonPage(vehicleUrl(group0Ids, 0), {
        "@odata.context": "vehicles",
        "@odata.count": 1001,
        value: group0Page0,
      }),
      makeJsonPage(vehicleUrl(group0Ids, 1000), {
        "@odata.context": "vehicles",
        "@odata.count": 1001,
        value: group0Page1,
      }),
      makeJsonPage(vehicleUrl(group1Ids, 0), {
        "@odata.context": "vehicles",
        "@odata.count": 2,
        value: group1Page0,
      }),
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording(pages),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(5);
    expect(res.vehicles).toHaveLength(1003);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      expect(res.finalOutcome.outcomes).toHaveLength(21);
      expect(
        res.finalOutcome.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }
  });

  test("handles trailing 1-yard groups cleanly on both 20-yard and 39-yard rosters (including dormant yards)", async () => {
    // 20-yard roster (19 + 1): trailing 1-yard group contributes to sourceClaimedTotal.
    const ids20 = Array.from({ length: 20 }, (_, i) => i + 1);
    const group0Ids20 = ids20.slice(0, 19);
    const group1Ids20 = ids20.slice(19);

    const group0Cars20 = Array.from({ length: 38 }, (_, i) =>
      makeVehicleRecord(i + 1, group0Ids20[i % 19] ?? 1, { vin: makeVin(i + 1) }),
    );

    const group1Cars20 = Array.from({ length: 50 }, (_, i) =>
      makeVehicleRecord(100 + i, 20, { vin: makeVin(100 + i) }),
    );

    const res20 = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 20,
            value: ids20.map((id) => makeLocationRecord(id)),
          }),
          makeJsonPage(vehicleUrl(group0Ids20, 0), {
            "@odata.context": "vehicles",
            "@odata.count": group0Cars20.length,
            value: group0Cars20,
          }),
          makeJsonPage(vehicleUrl(group1Ids20, 0), {
            "@odata.context": "vehicles",
            "@odata.count": group1Cars20.length,
            value: group1Cars20,
          }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res20.finalOutcome)).toBe(true);
    expect(res20.vehicles).toHaveLength(88);

    if (ChunkRunOutcome.$is("Complete")(res20.finalOutcome)) {
      expect(res20.finalOutcome.outcomes).toHaveLength(20);
      expect(
        res20.finalOutcome.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }

    // 39-yard roster (19 + 19 + 1) with dormant 0-car yard 19 in Group 0:
    // trailing 1-yard Group 2 finishing last must still confirm dormant yards as AcceptedYard(0).
    const ids39 = Array.from({ length: 39 }, (_, i) => i + 1);
    const g0 = ids39.slice(0, 19);
    const g1 = ids39.slice(19, 38);
    const g2 = ids39.slice(38);

    // Omit yard 19 so it is dormant with 0 vehicles.
    const g0Cars = g0
      .filter((id) => id !== 19)
      .map((id, idx) => makeVehicleRecord(idx + 1, id, { vin: makeVin(idx + 1) }));

    const g1Cars = g1.map((id, idx) =>
      makeVehicleRecord(100 + idx, id, { vin: makeVin(100 + idx) }),
    );

    const g2Cars = [makeVehicleRecord(200, 39, { vin: makeVin(200) })];

    const res39 = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 39,
            value: ids39.map((id) => makeLocationRecord(id)),
          }),
          makeJsonPage(vehicleUrl(g0, 0), {
            "@odata.context": "vehicles",
            "@odata.count": g0Cars.length,
            value: g0Cars,
          }),
          makeJsonPage(vehicleUrl(g1, 0), {
            "@odata.context": "vehicles",
            "@odata.count": g1Cars.length,
            value: g1Cars,
          }),
          makeJsonPage(vehicleUrl(g2, 0), {
            "@odata.context": "vehicles",
            "@odata.count": g2Cars.length,
            value: g2Cars,
          }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res39.finalOutcome)).toBe(true);
    expect(res39.vehicles).toHaveLength(38);

    if (ChunkRunOutcome.$is("Complete")(res39.finalOutcome)) {
      expect(res39.finalOutcome.outcomes).toHaveLength(39);
      expect(
        res39.finalOutcome.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);

      const dormant = res39.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "19",
      );

      expect(dormant !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(dormant)).toBe(true);

      if (dormant !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(dormant)) {
        expect(dormant.observedCount).toBe(0);
      }
    }
  });

  test("fails closed on a short page even when another yard is held so stocked yards are never accepted as 0 cars", async () => {
    const ids = Array.from({ length: 19 }, (_, i) => i + 1);

    // Yard 1 has >30% bad rows (would be held if finalized), yard 2 has 90 valid rows,
    // yards 3..19 got truncated off a short 93-row page against @odata.count=19944.
    const shortPageRows = [
      makeVehicleRecord(1, 1, { vin: makeVin(1) }),
      makeVehicleRecord(2, 1, { vin: "RND1111111111111111" }),
      makeVehicleRecord(3, 1, { vin: "RND2222222222222222" }),
      ...Array.from({ length: 90 }, (_, i) =>
        makeVehicleRecord(10 + i, 2, { vin: makeVin(10 + i) }),
      ),
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 19,
            value: ids.map((id) => makeLocationRecord(id)),
          }),
          makeJsonPage(vehicleUrl(ids, 0), {
            "@odata.context": "vehicles",
            "@odata.count": 19_944,
            value: shortPageRows,
          }),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(res.finalOutcome.reason).toContain("ended early");
      expect(
        res.finalOutcome.outcomes.some((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(false);
    }
  });

  test("fails closed on a truncated group losing <5% of total inventory", async () => {
    // 2 groups: Group 0 has 1,000 cars (complete); Group 1 claims 500 cars but returns only 460
    // (40 lost = 2.7% < 5% engine source-total tolerance, but > 3-row per-group drift limit).
    const ids = Array.from({ length: 21 }, (_, i) => i + 1);
    const group0Ids = ids.slice(0, 19);
    const group1Ids = ids.slice(19);

    const group0Cars = Array.from({ length: 1000 }, (_, i) =>
      makeVehicleRecord(i + 1, group0Ids[i % 19] ?? 1, { vin: makeVin(i + 1) }),
    );

    const group1Truncated = Array.from({ length: 460 }, (_, i) =>
      makeVehicleRecord(2000 + i, group1Ids[i % 2] ?? 20, { vin: makeVin(2000 + i) }),
    );

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 21,
            value: ids.map((id) => makeLocationRecord(id)),
          }),
          makeJsonPage(vehicleUrl(group0Ids, 0), {
            "@odata.context": "vehicles",
            "@odata.count": 1000,
            value: group0Cars,
          }),
          makeJsonPage(vehicleUrl(group1Ids, 0), {
            "@odata.context": "vehicles",
            "@odata.count": 500,
            value: group1Truncated,
          }),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(res.finalOutcome.reason).toContain("ended early");
    }
  });

  test("fails closed when @odata.count is missing on non-empty or empty vehicle pages", async () => {
    const missingCountNonEmpty = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 2,
            value: [makeLocationRecord(39), makeLocationRecord(40)],
          }),
          makeJsonPage(vehicleUrl([39, 40], 0), {
            "@odata.context": "vehicles",
            value: [makeVehicleRecord(1, 39)],
          }),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(missingCountNonEmpty.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(missingCountNonEmpty.finalOutcome)) {
      expect(missingCountNonEmpty.finalOutcome.reason).toContain("omitted @odata.count");
    }

    const missingCountEmpty = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 1,
            value: [makeLocationRecord(39)],
          }),
          makeJsonPage(vehicleUrl([39], 0), {
            "@odata.context": "vehicles",
            value: [],
          }),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(missingCountEmpty.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(missingCountEmpty.finalOutcome)) {
      const only = missingCountEmpty.finalOutcome.outcomes[0];
      expect(only !== undefined && VerifiedYardOutcomes.$is("KeptYard")(only)).toBe(true);

      if (only !== undefined && VerifiedYardOutcomes.$is("KeptYard")(only)) {
        expect(only.reason).toBe("unreadable-opening");
      }
    }
  });

  test("supports custom excludedLocationIds, accepts confirmed-empty single yard, and fails on zero discovered yards", async () => {
    const customSource = createRow52Source({ excludedLocationIds: new Set([83, 110]) });

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: customSource,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 3,
            value: [makeLocationRecord(39), makeLocationRecord(83), makeLocationRecord(110)],
          }),
          makeJsonPage(vehicleUrl([39], 0), {
            "@odata.context": "vehicles",
            "@odata.count": 0,
            value: [],
          }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      expect(res.finalOutcome.outcomes).toHaveLength(1);
      const only = res.finalOutcome.outcomes[0];
      expect(only !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(only)).toBe(true);

      if (only !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(only)) {
        expect(only.yard.code).toBe("39");
        expect(only.observedCount).toBe(0);
      }
    }

    const zeroYards = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 1,
            value: [makeLocationRecord(83)],
          }),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(zeroYards.finalOutcome)).toBe(true);
  });

  test("isolates a single yard exceeding 30% rejected rows while sibling yards in the group publish", async () => {
    const pages = [
      makeJsonPage(locationUrl(0), {
        "@odata.context": "locations",
        "@odata.count": 2,
        value: [makeLocationRecord(39), makeLocationRecord(40)],
      }),
      makeJsonPage(vehicleUrl([39, 40], 0), {
        "@odata.context": "vehicles",
        "@odata.count": 4,
        value: [
          makeVehicleRecord(1, 39, { vin: "2MEFM75W4XX703938" }),
          makeVehicleRecord(2, 39, { vin: "RND1111111111111111" }),
          makeVehicleRecord(3, 39, { vin: "RND2222222222222222" }),
          makeVehicleRecord(4, 40, { vin: "1HGCM82633A004352" }),
        ],
      }),
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording(pages),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const yard39 = res.finalOutcome.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "39",
    );

    const yard40 = res.finalOutcome.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "40",
    );

    expect(yard39 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yard39)).toBe(true);

    if (yard39 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yard39)) {
      expect(yard39.reason).toBe("unreadable-slice-cap-exceeded");
    }

    expect(yard40 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard40)).toBe(true);
    expect(res.vehicles.map((e) => e.vehicle.vin)).toEqual(["1HGCM82633A004352"]);
  });

  test("keeps newest first-seen row on same-yard duplicate VIN, drops departed prior cars, and resolves cross-yard duplicate VINs to prior owner", async () => {
    const sharedVin = "JHMES16555S004774";
    const dupVin = "2MEFM75W4XX703938";
    const departedVin = "1G1ZB5ST0LF900001";

    const pages = [
      makeJsonPage(locationUrl(0), {
        "@odata.context": "locations",
        "@odata.count": 2,
        value: [makeLocationRecord(59), makeLocationRecord(88)],
      }),
      makeJsonPage(vehicleUrl([59, 88], 0), {
        "@odata.context": "vehicles",
        "@odata.count": 4,
        value: [
          makeVehicleRecord(1, 59, { vin: dupVin, row: "16", dateAdded: "2026-12-27T12:00:00Z" }),
          makeVehicleRecord(2, 59, { vin: dupVin, row: "12", dateAdded: "2026-12-20T12:00:00Z" }),
          makeVehicleRecord(3, 59, { vin: sharedVin }),
          makeVehicleRecord(4, 88, { vin: sharedVin }),
        ],
      }),
    ];

    const basePrior: CensusVehicle = {
      source: "row52",
      vin: sharedVin,
      year: 2005,
      make: "Honda",
      model: "Civic",
      color: "Black",
      stockNumber: "B8000004",
      imageUrl: null,
      availableDate: "2026-12-27T12:00:00Z",
      locationCode: "88",
      locationName: "PICK-n-PULL Yard 88",
      locationCity: "Sacramento",
      state: "California",
      stateAbbr: "CA",
      lat: 38.71962,
      lng: -121.32558,
      section: null,
      row: "14",
      space: "A2",
      detailsUrl: `https://row52.com/Vehicle/Index/${sharedVin}`,
      partsUrl: "",
      pricesUrl: "",
      engine: null,
      trim: null,
      transmission: null,
    };

    const departedPrior: CensusVehicle = {
      ...basePrior,
      vin: departedVin,
      locationCode: "59",
      locationName: "PICK-n-PULL Yard 59",
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording(pages),
        priorState: {
          priorCountsByYard: new Map([
            ["59", 1],
            ["88", 1],
          ]),
          priorVehiclesByYard: new Map([
            ["59", [departedPrior]],
            ["88", [basePrior]],
          ]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.some((e) => e.vehicle.vin === departedVin)).toBe(false);

    // Same-yard duplicate VIN keeps the first (newest dateAdded desc) occurrence.
    const dupPublished = res.vehicles.filter((e) => e.vehicle.vin === dupVin);
    expect(dupPublished).toHaveLength(1);
    expect(dupPublished[0]?.vehicle.row).toBe("16");

    // Cross-yard duplicate VIN resolves to prior owner (yard 88).
    const sharedPublished = res.vehicles.filter((e) => e.vehicle.vin === sharedVin);
    expect(sharedPublished).toHaveLength(1);
    expect(sharedPublished[0]?.vehicle.locationCode).toBe("88");
    expect(res.warnings.some((w) => w.includes(sharedVin))).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      for (const o of res.finalOutcome.outcomes) {
        expect(VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);

        if (VerifiedYardOutcomes.$is("AcceptedYard")(o)) {
          expect(o.keptVehicles).toHaveLength(0);
        }
      }
    }
  });

  test("requests the extra page when mid-crawl additions push @odata.count past a 1,000 multiple", async () => {
    const ids = [39, 40];

    const page0 = Array.from({ length: 1000 }, (_, i) =>
      makeVehicleRecord(i + 1, ids[i % 2] ?? 39, { vin: makeVin(i + 1) }),
    );

    const page1 = Array.from({ length: 1000 }, (_, i) =>
      makeVehicleRecord(1001 + i, ids[i % 2] ?? 39, { vin: makeVin(1001 + i) }),
    );

    const page2 = [
      makeVehicleRecord(2001, 39, { vin: makeVin(2001) }),
      makeVehicleRecord(2002, 40, { vin: makeVin(2002) }),
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 2,
            value: ids.map((id) => makeLocationRecord(id)),
          }),
          makeJsonPage(vehicleUrl(ids, 0), {
            "@odata.context": "vehicles",
            "@odata.count": 2000,
            value: page0,
          }),
          makeJsonPage(vehicleUrl(ids, 1000), {
            "@odata.context": "vehicles",
            "@odata.count": 2002,
            value: page1,
          }),
          makeJsonPage(vehicleUrl(ids, 2000), {
            "@odata.context": "vehicles",
            "@odata.count": 2002,
            value: page2,
          }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(4);
    expect(res.vehicles).toHaveLength(2002);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      expect(
        res.finalOutcome.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }
  });

  test("completes cleanly when a group shrinks from 1,001 to 1,000 on an empty last page (with and without prior data)", async () => {
    // 20-yard roster (Group 0: 19 yards, Group 1: 1 yard) so Group 0 hits an empty last page
    // while Group 1 is still queued (allGroupsCompleted is still false on that page).
    const ids = Array.from({ length: 20 }, (_, i) => i + 1);
    const group0Ids = ids.slice(0, 19);
    const group1Ids = ids.slice(19);

    const group0Page0 = Array.from({ length: 1000 }, (_, i) =>
      makeVehicleRecord(i + 1, group0Ids[i % 19] ?? 1, { vin: makeVin(i + 1) }),
    );

    const group1Page0 = [makeVehicleRecord(2001, 20, { vin: makeVin(2001) })];

    const recording = makeRecording([
      makeJsonPage(locationUrl(0), {
        "@odata.context": "locations",
        "@odata.count": 20,
        value: ids.map((id) => makeLocationRecord(id)),
      }),
      makeJsonPage(vehicleUrl(group0Ids, 0), {
        "@odata.context": "vehicles",
        "@odata.count": 1001,
        value: group0Page0,
      }),
      makeJsonPage(vehicleUrl(group0Ids, 1000), {
        "@odata.context": "vehicles",
        "@odata.count": 1000,
        value: [],
      }),
      makeJsonPage(vehicleUrl(group1Ids, 0), {
        "@odata.context": "vehicles",
        "@odata.count": 1,
        value: group1Page0,
      }),
    ]);

    // 1. Without prior data: must complete cleanly instead of holding yards for unconfirmed empty.
    const noPriorRes = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(noPriorRes.finalOutcome)).toBe(true);
    expect(noPriorRes.vehicles).toHaveLength(1001);

    if (ChunkRunOutcome.$is("Complete")(noPriorRes.finalOutcome)) {
      expect(noPriorRes.finalOutcome.outcomes).toHaveLength(20);
      expect(
        noPriorRes.finalOutcome.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }

    // 2. With departed prior vehicles: 0 departed cars kept across all yards.
    const makePrior = (vin: string, code: string): CensusVehicle => ({
      source: "row52",
      vin,
      year: 2005,
      make: "Honda",
      model: "Civic",
      color: "Black",
      stockNumber: "B9999999",
      imageUrl: null,
      availableDate: "2026-12-27T12:00:00Z",
      locationCode: code,
      locationName: `PICK-n-PULL Yard ${code}`,
      locationCity: "Sacramento",
      state: "California",
      stateAbbr: "CA",
      lat: 38.71962,
      lng: -121.32558,
      section: null,
      row: "14",
      space: "A2",
      detailsUrl: `https://row52.com/Vehicle/Index/${vin}`,
      partsUrl: "",
      pricesUrl: "",
      engine: null,
      trim: null,
      transmission: null,
    });

    const departedYard1 = makePrior("1G1ZB5ST0LF900011", "1");
    const departedYard20 = makePrior("1G1ZB5ST0LF900020", "20");

    const withPriorRes = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording,
        priorState: {
          priorCountsByYard: new Map([
            ["1", 53],
            ["20", 1],
          ]),
          priorVehiclesByYard: new Map([
            ["1", [departedYard1]],
            ["20", [departedYard20]],
          ]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(withPriorRes.finalOutcome)).toBe(true);
    expect(withPriorRes.vehicles).toHaveLength(1001);
    expect(withPriorRes.vehicles.some((e) => e.vehicle.vin === departedYard1.vin)).toBe(false);
    expect(withPriorRes.vehicles.some((e) => e.vehicle.vin === departedYard20.vin)).toBe(false);

    if (ChunkRunOutcome.$is("Complete")(withPriorRes.finalOutcome)) {
      for (const o of withPriorRes.finalOutcome.outcomes) {
        expect(VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);

        if (VerifiedYardOutcomes.$is("AcceptedYard")(o)) {
          expect(o.keptVehicles).toHaveLength(0);
        }
      }
    }
  });

  test("fails closed when the location directory returns fewer rows than @odata.count", async () => {
    const singlePageShort = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 50,
            value: [makeLocationRecord(39), makeLocationRecord(40)],
          }),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(singlePageShort.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(singlePageShort.finalOutcome)) {
      expect(singlePageShort.finalOutcome.reason).toContain("location directory ended early");
    }

    const firstHundred = Array.from({ length: 100 }, (_, i) => makeLocationRecord(i + 1));

    const multiPageShort = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 105,
            value: firstHundred,
          }),
          makeJsonPage(locationUrl(100), {
            "@odata.context": "locations",
            value: [makeLocationRecord(101)],
          }),
        ]),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(multiPageShort.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(multiPageShort.finalOutcome)) {
      expect(multiPageShort.finalOutcome.reason).toContain("location directory ended early");
    }
  });

  test("recovers from transient 503 and deferred 429 across checkpoint resume, and fails closed on persistent 403", async () => {
    const ids = [39, 40];

    const page0 = Array.from({ length: 1000 }, (_, i) =>
      makeVehicleRecord(i + 1, ids[i % 2] ?? 39, { vin: makeVin(i + 1) }),
    );

    const page1 = [makeVehicleRecord(1001, 39, { vin: makeVin(1001) })];

    const page0Url = vehicleUrl(ids, 0);
    const page1Url = vehicleUrl(ids, 1000);
    let saw503 = false;
    let saw429 = false;
    let dirCalls = 0;

    const recovered = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 2,
            value: ids.map((id) => makeLocationRecord(id)),
          }),
          makeJsonPage(page0Url, {
            "@odata.context": "vehicles",
            "@odata.count": 1001,
            value: page0,
          }),
          makeJsonPage(page1Url, {
            "@odata.context": "vehicles",
            "@odata.count": 1001,
            value: page1,
          }),
        ]),
        wrapFetch: (baseFetch) => async (input, init) => {
          const url = input instanceof URL ? input.href : input;

          if (url === locationUrl(0)) dirCalls += 1;

          if (url === page0Url && !saw503) {
            saw503 = true;

            return new Response("Service Unavailable", { status: 503 });
          }

          if (url === page1Url && !saw429) {
            saw429 = true;

            return new Response("Too Many Requests", {
              status: 429,
              headers: { "retry-after": "120" },
            });
          }

          return baseFetch(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(recovered.finalOutcome)).toBe(true);
    expect(saw503).toBe(true);
    expect(saw429).toBe(true);
    expect(dirCalls).toBe(1);
    expect(recovered.deferCount).toBe(1);
    expect(recovered.chunksExecuted).toBe(2);
    expect(recovered.vehicles).toHaveLength(1001);

    // Persistent HTTP 403 fails closed without publishing partial inventory.
    const blocked = await Effect.runPromise(
      replayRecordedRun({
        definition: ROW52_SOURCE,
        recording: makeRecording([
          makeJsonPage(locationUrl(0), {
            "@odata.context": "locations",
            "@odata.count": 2,
            value: ids.map((id) => makeLocationRecord(id)),
          }),
        ]),
        maxTransientAdvances: 0,
        wrapFetch: (baseFetch) => async (input, init) => {
          const url = input instanceof URL ? input.href : input;

          if (url === page0Url) {
            return new Response("Forbidden", { status: 403 });
          }

          return baseFetch(input, init);
        },
      }),
    );

    expect(
      ChunkRunOutcome.$is("Failed")(blocked.finalOutcome) ||
        ChunkRunOutcome.$is("RetryLater")(blocked.finalOutcome),
    ).toBe(true);
    expect(blocked.vehicles).toHaveLength(0);
  });
});
