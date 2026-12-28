import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { createInMemoryPartStore } from "../testing/replay.ts";
import { VerifiedYardOutcomes } from "./brand.ts";
import { EngineProgress } from "./progress.ts";
import {
  PageBody,
  VehicleResult,
  documentedOverride,
  type CensusVehicle,
  type IngestionDay,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import { createHttpTransportAdapter } from "./transport.ts";

const DAY: IngestionDay = "2027-01-05";

function makeYard(code: string, minimum = 1): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "Op",
    address: "1 Main",
    city: "Austin",
    state: "TX",
    stateName: "Texas",
    postalCode: "78701",
    lat: 30.26,
    lng: -97.74,
    websiteUrl: "https://yard.example",
    phone: "512-555-0100",
    email: null,
    service: { kind: "self_service" },
    initialMinimumCount: minimum,
  };
}

function makeVehicle(yard: YardDefinition, overrides: Partial<CensusVehicle>): CensusVehicle {
  return {
    source: "calton",
    vin: "",
    year: 2018,
    make: "Toyota",
    model: "Camry",
    color: "Silver",
    stockNumber: "STK-1",
    imageUrl: null,
    availableDate: DAY,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: 30.26,
    lng: -97.74,
    section: null,
    row: "1",
    space: null,
    detailsUrl: yard.websiteUrl,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
    ...overrides,
  };
}

const RowSchema = Schema.Struct({
  vin: Schema.String,
  stock: Schema.NullOr(Schema.String),
  year: Schema.optionalKey(Schema.Int),
  make: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  row: Schema.optionalKey(Schema.NullOr(Schema.String)),
  availableDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
  color: Schema.optionalKey(Schema.NullOr(Schema.String)),
  imageUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  engine: Schema.optionalKey(Schema.NullOr(Schema.String)),
  trim: Schema.optionalKey(Schema.NullOr(Schema.String)),
  yardCode: Schema.optionalKey(Schema.String),
});

type Row = typeof RowSchema.Type;

const PayloadSchema = Schema.fromJsonString(
  Schema.Struct({
    cars: Schema.Array(RowSchema),
    claimedTotal: Schema.optionalKey(Schema.Int),
  }),
);

const decodePayload = Schema.decodeUnknownSync(PayloadSchema);

function makeSource(options: {
  readonly yards: readonly YardDefinition[];
  readonly identityMode?: "vin-only" | "vin-or-yard-id" | undefined;
  readonly pages?:
    | readonly { readonly key: string; readonly url: string; readonly yardCode: string }[]
    | undefined;
  readonly maxPagesPerChunk?: number | undefined;
}): SourceDefinition<Row, undefined> {
  const defaultPages = options.yards.map((y, idx) => ({
    key: `p-${idx + 1}`,
    kind: "listing" as const,
    url: `https://yard.example/${y.code}`,
    expectedMime: "application/json" as const,
    yardCode: y.code,
  }));

  const limits =
    options.maxPagesPerChunk !== undefined
      ? {
          spacingMs: documentedOverride(0, "Unit test runs without network spacing."),
          maxPagesPerChunk: documentedOverride(
            options.maxPagesPerChunk,
            "Unit test verifies multi-chunk duplicate handling.",
          ),
        }
      : { spacingMs: documentedOverride(0, "Unit test runs without network spacing.") };

  return {
    source: "calton",
    identityMode: options.identityMode,
    yards: { kind: "static", yards: options.yards },
    site: {
      baseUrl: "https://yard.example",
      platform: "test",
      transport: "http",
      limits,
    },
    start: () => ({
      pages:
        options.pages?.map((p) => ({
          ...p,
          kind: "listing" as const,
          expectedMime: "application/json" as const,
        })) ?? defaultPages,
      initialState: undefined,
    }),
    read: (page, body) => {
      const parsed = decodePayload(PageBody.readText(body));
      const fallbackYard = page.yardCode ?? options.yards[0]?.code ?? "yard-1";

      return {
        cars: parsed.cars.map((row, idx) => ({
          yardCode: row.yardCode ?? fallbackYard,
          identityKey: row.stock?.trim() || `row-${idx}`,
          row,
        })),
        claimedTotal:
          parsed.claimedTotal !== undefined
            ? { scope: "yard" as const, count: parsed.claimedTotal }
            : undefined,
      };
    },
    toVehicle: (row, yard) =>
      VehicleResult.accepted(
        makeVehicle(yard, {
          vin: row.vin,
          stockNumber: row.stock,
          year: row.year ?? 2018,
          make: row.make ?? "Toyota",
          model: row.model ?? "Camry",
          row: row.row === undefined ? "1" : row.row,
          availableDate: row.availableDate === undefined ? DAY : row.availableDate,
          color: row.color === undefined ? "Silver" : row.color,
          imageUrl: row.imageUrl === undefined ? null : row.imageUrl,
          engine: row.engine === undefined ? null : row.engine,
          trim: row.trim === undefined ? null : row.trim,
        }),
      ),
  };
}

function jsonTransport(
  responses: Readonly<
    Record<string, { readonly cars: readonly Row[]; readonly claimedTotal?: number }>
  >,
) {
  return {
    adapters: new Map([
      [
        "http" as const,
        createHttpTransportAdapter(async (input) => {
          const url = input instanceof URL ? input.href : String(input);
          const payload = responses[url];

          return new Response(JSON.stringify(payload ?? { cars: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }),
      ],
    ]),
  };
}

describe("no-VIN unified engine support", () => {
  test("identityMode defaults to vin-only, while vin-or-yard-id mints normalized ~nv1: keys and skips rows with neither VIN nor yard ID", async () => {
    const yard = makeYard("yard-1");

    const cars: readonly Row[] = [
      { vin: "1HGCM82633A004352", stock: "REAL-1" },
      { vin: "", stock: "000000026776" },
      { vin: "N/A", stock: "f31456" },
      { vin: "", stock: null },
      { vin: "INVALID", stock: "   " },
    ];

    const transports = jsonTransport({ "https://yard.example/yard-1": { cars } });

    // Default vin-only rejects all VIN-less rows (only the real VIN survives; 4/5 rejected exceeds 30% cap).
    const vinOnlyRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard] }),
        day: DAY,
        runId: "r-vin-only",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(vinOnlyRes)).toBe(true);

    // vin-or-yard-id accepts the real VIN + 2 yard-ID rows and skips the 2 blank-VIN/blank-ID rows.
    // Include 6 valid cars so 2 skipped rows stay within the 30% unsettled share cap.
    const mixedCars: readonly Row[] = [
      ...cars,
      { vin: "", stock: "000000000443" },
      { vin: "", stock: "443" },
      { vin: "", stock: "26-286-3" },
      { vin: "", stock: "STK00007" },
    ];

    const store = createInMemoryPartStore();

    const optInRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-opt-in",
        cursor: null,
        partStore: store,
        transports: jsonTransport({ "https://yard.example/yard-1": { cars: mixedCars } }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(optInRes)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(optInRes)) return;

    const vehicles = (
      await Effect.runPromise(
        Effect.forEach(optInRes.vehicleParts, (ref) => EngineProgress.readVehiclePart(store, ref)),
      )
    ).flat();

    const keys = vehicles.map((e) => e.vehicle.vin);
    expect(keys).toEqual([
      "1HGCM82633A004352",
      "~nv1:calton:yard-1:000000026776:g1",
      "~nv1:calton:yard-1:F31456:g1",
      "~nv1:calton:yard-1:000000000443:g1",
      "~nv1:calton:yard-1:443:g1",
      "~nv1:calton:yard-1:26-286-3:g1",
      "~nv1:calton:yard-1:STK00007:g1",
    ]);
    expect(optInRes.counts.rejected).toBe(2);
  });

  test("scenario 4: two cars under the same normalized yard ID on the same day are both held out with diagnostic warning while other cars publish normally (single-page and multi-chunk)", async () => {
    const yard = makeYard("yard-1");

    // Multi-chunk test on a 10-car lot (8 good + 2 conflicting rows = 20% < 30% cap):
    // page 1 has "SB111236" + 4 good cars, page 2 has "  sb111236 " + 4 good cars.
    const definition = makeSource({
      yards: [yard],
      identityMode: "vin-or-yard-id",
      maxPagesPerChunk: 1,
      pages: [
        { key: "p1", url: "https://yard.example/p1", yardCode: yard.code },
        { key: "p2", url: "https://yard.example/p2", yardCode: yard.code },
      ],
    });

    const transports = jsonTransport({
      "https://yard.example/p1": {
        cars: [
          { vin: "", stock: "SB111236", year: 2014, make: "Ford", model: "Focus" },
          { vin: "", stock: "STK-A1", year: 2018, make: "Honda", model: "Civic" },
          { vin: "", stock: "STK-A2", year: 2018, make: "Honda", model: "Civic" },
          { vin: "", stock: "STK-A3", year: 2018, make: "Honda", model: "Civic" },
          { vin: "", stock: "STK-A4", year: 2018, make: "Honda", model: "Civic" },
        ],
      },
      "https://yard.example/p2": {
        cars: [
          { vin: "", stock: "  sb111236 ", year: 2016, make: "Honda", model: "Accord" },
          { vin: "", stock: "STK-B1", year: 2019, make: "Toyota", model: "Camry" },
          { vin: "", stock: "STK-B2", year: 2019, make: "Toyota", model: "Camry" },
          { vin: "", stock: "STK-B3", year: 2019, make: "Toyota", model: "Camry" },
          { vin: "", stock: "STK-B4", year: 2019, make: "Toyota", model: "Camry" },
        ],
        claimedTotal: 10,
      },
    });

    const store = createInMemoryPartStore();

    const chunk1 = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "r-dup-id",
        cursor: null,
        partStore: store,
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(chunk1)).toBe(true);

    if (!ChunkRunOutcome.$is("Continue")(chunk1)) return;

    const chunk2 = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "r-dup-id",
        cursor: chunk1.cursor,
        partStore: store,
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(chunk2)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(chunk2)) return;

    const published = (
      await Effect.runPromise(
        Effect.forEach(chunk2.vehicleParts, (ref) => EngineProgress.readVehiclePart(store, ref)),
      )
    ).flat();

    expect(published.map((e) => e.vehicle.vin)).toEqual([
      "~nv1:calton:yard-1:STK-A1:g1",
      "~nv1:calton:yard-1:STK-A2:g1",
      "~nv1:calton:yard-1:STK-A3:g1",
      "~nv1:calton:yard-1:STK-A4:g1",
      "~nv1:calton:yard-1:STK-B1:g1",
      "~nv1:calton:yard-1:STK-B2:g1",
      "~nv1:calton:yard-1:STK-B3:g1",
      "~nv1:calton:yard-1:STK-B4:g1",
    ]);
    expect(published.some((e) => e.vehicle.vin.includes("SB111236"))).toBe(false);
    expect(chunk2.counts.accepted).toBe(8);
    expect(chunk2.counts.duplicates).toBe(2);
    expect(
      chunk2.diagnostics.warnings.some(
        (w) => w.includes("SB111236") && w.includes("yard-1") && w.includes("2 conflicting rows"),
      ),
    ).toBe(true);

    const outcome = chunk2.outcomes[0];
    expect(outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.observedCount).toBe(8);
      expect(outcome.unsettledShareRatio).toBeCloseTo(0.2, 5);
    }
  });

  test("same car sighted twice across chunks keeps the single richest sighting, while differing row/date facts hold both out", async () => {
    const yard = makeYard("yard-1");

    const definition = makeSource({
      yards: [yard],
      identityMode: "vin-or-yard-id",
      maxPagesPerChunk: 1,
      pages: [
        { key: "p1", url: "https://yard.example/p1", yardCode: yard.code },
        { key: "p2", url: "https://yard.example/p2", yardCode: yard.code },
      ],
    });

    const fillers: Row[] = Array.from({ length: 6 }, (_, i) => ({
      vin: "",
      stock: `FILL-${i + 1}`,
      year: 2016,
      make: "Nissan",
      model: "Altima",
    }));

    // p1 has sparse sighting of SAME-1 and rich sighting of SAME-2, plus DIFF-ROW at row A1.
    // p2 repeats SAME-1 with richer fields (photo/color/engine/trim), repeats SAME-2 sparsely,
    // and repeats DIFF-ROW at row B9 (differing fact -> conflict).
    const transports = jsonTransport({
      "https://yard.example/p1": {
        cars: [
          ...fillers,
          {
            vin: "",
            stock: "SAME-1",
            year: 2018,
            make: "Toyota",
            model: "4 RUNNER",
            row: "A1",
            availableDate: DAY,
            color: null,
            imageUrl: null,
            engine: null,
            trim: null,
          },
          {
            vin: "",
            stock: "SAME-2",
            year: 2017,
            make: "Honda",
            model: "Civic",
            row: "C3",
            availableDate: DAY,
            color: "Blue",
            imageUrl: "https://yard.example/civic.jpg",
            engine: "2.0L",
            trim: "EX",
          },
          {
            vin: "",
            stock: "DIFF-ROW",
            year: 2015,
            make: "Ford",
            model: "Focus",
            row: "A1",
            availableDate: DAY,
          },
        ],
      },
      "https://yard.example/p2": {
        cars: [
          {
            vin: "",
            stock: "same-1",
            year: 2018,
            make: "TOYOTA",
            model: "4Runner",
            row: "a1",
            availableDate: DAY,
            color: "Red",
            imageUrl: "https://yard.example/4runner.jpg",
            engine: "4.0L V6",
            trim: "SR5",
          },
          {
            vin: "",
            stock: "same-2",
            year: 2017,
            make: "Honda",
            model: "Civic",
            row: "C3",
            availableDate: DAY,
            color: null,
            imageUrl: null,
            engine: null,
            trim: null,
          },
          {
            vin: "",
            stock: "diff-row",
            year: 2015,
            make: "Ford",
            model: "Focus",
            row: "B9",
            availableDate: DAY,
          },
        ],
      },
    });

    const store = createInMemoryPartStore();

    const chunk1 = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "r-repeat-richness",
        cursor: null,
        partStore: store,
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(chunk1)).toBe(true);

    if (!ChunkRunOutcome.$is("Continue")(chunk1)) return;

    const chunk2 = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "r-repeat-richness",
        cursor: chunk1.cursor,
        partStore: store,
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(chunk2)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(chunk2)) return;

    const published = (
      await Effect.runPromise(
        Effect.forEach(chunk2.vehicleParts, (ref) => EngineProgress.readVehiclePart(store, ref)),
      )
    ).flat();

    expect(published.map((e) => e.vehicle.vin)).toEqual([
      ...fillers.map((f) => `~nv1:calton:yard-1:${f.stock}:g1`),
      "~nv1:calton:yard-1:SAME-1:g1",
      "~nv1:calton:yard-1:SAME-2:g1",
    ]);

    const same1 = published.find((e) => e.vehicle.vin.includes("SAME-1"))?.vehicle;
    const same2 = published.find((e) => e.vehicle.vin.includes("SAME-2"))?.vehicle;

    // SAME-1 upgraded from chunk 2's richer sighting; SAME-2 retained chunk 1's richer sighting.
    expect(same1?.imageUrl).toBe("https://yard.example/4runner.jpg");
    expect(same1?.color).toBe("Red");
    expect(same1?.engine).toBe("4.0L V6");
    expect(same1?.trim).toBe("SR5");

    expect(same2?.imageUrl).toBe("https://yard.example/civic.jpg");
    expect(same2?.color).toBe("Blue");
    expect(same2?.engine).toBe("2.0L");
    expect(same2?.trim).toBe("EX");

    // DIFF-ROW held out with conflict diagnostic; SAME-1/SAME-2 emitted no conflict warning.
    expect(published.some((e) => e.vehicle.vin.includes("DIFF-ROW"))).toBe(false);
    expect(chunk2.diagnostics.warnings.some((w) => w.includes("DIFF-ROW"))).toBe(true);
    expect(chunk2.diagnostics.warnings.some((w) => w.includes("SAME-1"))).toBe(false);
    expect(chunk2.diagnostics.warnings.some((w) => w.includes("SAME-2"))).toBe(false);
  });

  test("skips cross-yard VIN deduplication for synthetic ~nv1: keys while still deduping real VINs across yards", async () => {
    const yardA = makeYard("yard-a");
    const yardB = makeYard("yard-b");
    const sharedRealVin = "1HGCM82633A004352";

    const transports = jsonTransport({
      "https://yard.example/yard-a": {
        cars: [
          { vin: "", stock: "STK-100" },
          { vin: sharedRealVin, stock: "R1" },
        ],
      },
      "https://yard.example/yard-b": {
        cars: [
          { vin: "", stock: "STK-100" },
          { vin: sharedRealVin, stock: "R2" },
        ],
      },
    });

    const store = createInMemoryPartStore();

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yardA, yardB], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-cross-yard",
        cursor: null,
        partStore: store,
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res)) return;

    const published = (
      await Effect.runPromise(
        Effect.forEach(res.vehicleParts, (ref) => EngineProgress.readVehiclePart(store, ref)),
      )
    ).flat();

    expect(published.map((e) => e.vehicle.vin)).toEqual([
      "~nv1:calton:yard-a:STK-100:g1",
      sharedRealVin,
      "~nv1:calton:yard-b:STK-100:g1",
    ]);
    expect(res.diagnostics.warnings.some((w) => w.includes("~nv1:"))).toBe(false);
    expect(res.diagnostics.warnings.some((w) => w.includes(sharedRealVin))).toBe(true);
  });

  test("scenario 5: overnight ID-scheme change (<15% ID overlap with >=60% YMM overlap across >=20 prior cars) holds yard as id-scheme-churn", async () => {
    const yard = makeYard("yard-1");
    const models = ["Camry", "Corolla", "4Runner", "Civic", "Accord"] as const;

    const priorVehicles = Array.from({ length: 25 }, (_, i) => {
      const stock = `STK${String(i + 1).padStart(5, "0")}`;

      const key =
        VehicleKey.format({ source: "calton", yard: yard.code, yardId: stock, gen: 1 }) ?? "";

      return makeVehicle(yard, {
        vin: key,
        stockNumber: stock,
        year: 2010 + (i % 10),
        make: i % 2 === 0 ? "Toyota" : "Honda",
        model: models[i % models.length] ?? "Camry",
      });
    });

    // Overnight ID scheme switches from STK00001..25 to UNIT-1001..1025 (2 overlapping IDs = 8% < 15%,
    // 20 identical YMMs = 80% >= 60%, including case/spelling variation "4 RUNNER" -> "4Runner").
    const churnedCars: Row[] = priorVehicles.map((pv, i) => ({
      vin: "",
      stock: i < 2 ? (pv.stockNumber ?? `UNIT-${i}`) : `UNIT-${1000 + i}`,
      year: i < 20 ? pv.year : 2024,
      make: i < 20 ? pv.make : "Subaru",
      model: i < 20 ? (pv.model === "4Runner" ? "4 RUNNER" : pv.model) : "Outback",
    }));

    const store = createInMemoryPartStore();

    const churnRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-churn",
        cursor: null,
        partStore: store,
        transports: jsonTransport({ "https://yard.example/yard-1": { cars: churnedCars } }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(churnRes)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(churnRes)) return;

    expect(churnRes.outcomes).toHaveLength(1);
    const held = churnRes.outcomes[0];
    expect(held && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

    if (held && VerifiedYardOutcomes.$is("KeptYard")(held)) {
      expect(held.reason).toBe("id-scheme-churn");
      expect(held.priorCount).toBe(25);
      expect(held.observedCount).toBe(25);
    }

    // Control 1: when ID overlap is >= 15% (e.g. 5/25 = 20%), yard publishes normally.
    const normalTurnover: Row[] = priorVehicles.map((pv, i) => ({
      vin: "",
      stock: i < 5 ? (pv.stockNumber ?? `UNIT-${i}`) : `UNIT-${2000 + i}`,
      year: pv.year,
      make: pv.make,
      model: pv.model,
    }));

    const okRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-normal",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({ "https://yard.example/yard-1": { cars: normalTurnover } }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(okRes)).toBe(true);

    // Control 2: when prior non-VIN count |P| < 20 (e.g. 19 cars), detector does NOT trigger.
    const smallPrior = priorVehicles.slice(0, 19);

    const smallRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-small-prior",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": { cars: churnedCars.slice(0, 19) },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, smallPrior.length]]),
          priorVehiclesByYard: new Map([[yard.code, smallPrior]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(smallRes)).toBe(true);
  });

  test("g2 prior cars in runner-finalize with 10 stated / 9 read are accepted (not held at 100% unread) and keep only the 1 unread g2 key", async () => {
    const yard = makeYard("yard-1");

    const priorVehicles = Array.from({ length: 10 }, (_, i) => {
      const stock = `STK-${String(i + 1).padStart(2, "0")}`;
      const key = VehicleKey.format({ source: "calton", yard: yard.code, yardId: stock, gen: 2 });

      if (key === null) throw new Error("Invalid key");

      return makeVehicle(yard, { vin: key, stockNumber: stock });
    });

    const incoming: Row[] = priorVehicles
      .slice(0, 9)
      .map((pv) => ({ vin: "", stock: pv.stockNumber }));

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-g2-prior",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": { cars: incoming, claimedTotal: 10 },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, 10]]),
          priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res)) return;

    const outcome = res.outcomes[0];
    expect(outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.observedCount).toBe(9);
      expect(outcome.keptVehicles.map((k) => k.vin)).toEqual(["~nv1:calton:yard-1:STK-10:g2"]);
      expect(outcome.unsettledShareRatio).toBeCloseTo(0.1, 5);
    }
  });

  test("holding a conflicting duplicate synthetic ID preserves the live prior car (including g2+) via keepPrior instead of dropping it", async () => {
    const yard = makeYard("yard-1");
    const movedPriorKey = "~nv1:calton:yard-1:MOVED-1:g2";

    const priorVehicles = [
      makeVehicle(yard, { vin: movedPriorKey, stockNumber: "MOVED-1", row: "A1" }),
      ...Array.from({ length: 6 }, (_, i) =>
        makeVehicle(yard, {
          vin: `~nv1:calton:yard-1:OK-${i + 1}:g1`,
          stockNumber: `OK-${i + 1}`,
        }),
      ),
    ];

    const transports = jsonTransport({
      "https://yard.example/yard-1": {
        cars: [
          { vin: "", stock: "MOVED-1", row: "A1" },
          { vin: "", stock: "MOVED-1", row: "B2" },
          ...Array.from({ length: 6 }, (_, i) => ({ vin: "", stock: `OK-${i + 1}` })),
        ],
      },
    });

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-dup-keep-prior",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports,
        priorState: {
          priorCountsByYard: new Map([[yard.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res)) return;

    const outcome = res.outcomes[0];
    expect(outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.observedCount).toBe(6);
      expect(outcome.keptVehicles).toHaveLength(1);
      expect(outcome.keptVehicles[0]?.vin).toBe(movedPriorKey);
      expect(outcome.keptVehicles[0]?.source).toBe("two-list-conflict");
    }
  });

  test("null row or availableDate is treated as unknown (not a conflict) and prefers the non-null field when collapsing across chunks", async () => {
    const yard = makeYard("yard-1");

    const definition = makeSource({
      yards: [yard],
      identityMode: "vin-or-yard-id",
      maxPagesPerChunk: 1,
      pages: [
        { key: "p1", url: "https://yard.example/p1", yardCode: yard.code },
        { key: "p2", url: "https://yard.example/p2", yardCode: yard.code },
      ],
    });

    const transports = jsonTransport({
      "https://yard.example/p1": {
        cars: [
          {
            vin: "",
            stock: "NULL-ROW",
            year: 2018,
            make: "Toyota",
            model: "Camry",
            row: null,
            availableDate: null,
            color: "Blue",
            imageUrl: "https://yard.example/camry.jpg",
            engine: "2.5L",
            trim: "SE",
          },
          {
            vin: "",
            stock: "NULL-DATE",
            year: 2017,
            make: "Honda",
            model: "Civic",
            row: "R4",
            availableDate: null,
          },
        ],
      },
      "https://yard.example/p2": {
        cars: [
          {
            vin: "",
            stock: "null-row",
            year: 2018,
            make: "Toyota",
            model: "Camry",
            row: "1",
            availableDate: "2027-01-04",
            color: null,
            imageUrl: null,
            engine: null,
            trim: null,
          },
          {
            vin: "",
            stock: "null-date",
            year: 2017,
            make: "Honda",
            model: "Civic",
            row: null,
            availableDate: "2027-01-03",
          },
        ],
      },
    });

    const store = createInMemoryPartStore();

    const chunk1 = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "r-null-unknown",
        cursor: null,
        partStore: store,
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(chunk1)).toBe(true);

    if (!ChunkRunOutcome.$is("Continue")(chunk1)) return;

    const chunk2 = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "r-null-unknown",
        cursor: chunk1.cursor,
        partStore: store,
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(chunk2)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(chunk2)) return;

    const published = (
      await Effect.runPromise(
        Effect.forEach(chunk2.vehicleParts, (ref) => EngineProgress.readVehiclePart(store, ref)),
      )
    ).flat();

    expect(published).toHaveLength(2);
    expect(chunk2.diagnostics.warnings).toEqual([]);

    const nullRow = published.find((e) => e.vehicle.vin.includes("NULL-ROW"))?.vehicle;
    const nullDate = published.find((e) => e.vehicle.vin.includes("NULL-DATE"))?.vehicle;

    expect(nullRow?.row).toBe("1");
    expect(nullRow?.availableDate).toBe("2027-01-04");
    expect(nullRow?.imageUrl).toBe("https://yard.example/camry.jpg");
    expect(nullRow?.color).toBe("Blue");
    expect(nullDate?.row).toBe("R4");
    expect(nullDate?.availableDate).toBe("2027-01-03");
  });

  test("same car emitted both with a real VIN and without a VIN in the same run collapses to the real VIN so 10 cars never publish as 11", async () => {
    const yard = makeYard("yard-1");
    const realVin = "1HGCM82633A004352";

    const cars: Row[] = [
      { vin: realVin, stock: "F31456", year: 2018, make: "HONDA", model: "Civic" },
      { vin: "", stock: "f31456", year: 2018, make: "Honda", model: "Civic" },
      ...Array.from({ length: 9 }, (_, i) => ({
        vin: "",
        stock: `STK-${i + 1}`,
        year: 2016,
        make: "Toyota",
        model: "Camry",
      })),
    ];

    const store = createInMemoryPartStore();

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-real-and-synth",
        cursor: null,
        partStore: store,
        transports: jsonTransport({
          "https://yard.example/yard-1": { cars, claimedTotal: 10 },
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res)) return;

    const published = (
      await Effect.runPromise(
        Effect.forEach(res.vehicleParts, (ref) => EngineProgress.readVehiclePart(store, ref)),
      )
    ).flat();

    expect(published).toHaveLength(10);
    expect(published.some((e) => e.vehicle.vin === realVin)).toBe(true);
    expect(published.some((e) => e.vehicle.vin.includes("F31456"))).toBe(false);

    const outcome = res.outcomes[0];
    expect(outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.observedCount).toBe(10);
    }
  });

  test("real-VIN prior outage (60 live real-VIN cars reading N/A) holds yard, while 1 real-VIN car reading N/A keeps its prior real VIN cleanly with 0 synthetic replacements", async () => {
    const yard = makeYard("yard-1");

    // (a) 60 live real-VIN cars all reading N/A -> yard MUST be held (NOT published as 60 synthetic cars).
    const prior60 = Array.from({ length: 60 }, (_, i) =>
      makeVehicle(yard, {
        vin: `1HGCM82633A00${String(5000 + i)}`,
        stockNumber: `R-${i}`,
        year: 2010,
        make: "Honda",
        model: "Civic",
      }),
    );

    const outageRows: Row[] = prior60.map((pv) => ({
      vin: "N/A",
      stock: pv.stockNumber,
      year: pv.year,
      make: pv.make,
      model: pv.model,
    }));

    const outageRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-vin-outage-60",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": { cars: outageRows, claimedTotal: 60 },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, prior60.length]]),
          priorVehiclesByYard: new Map([[yard.code, prior60]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(outageRes)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(outageRes)) return;

    const held = outageRes.outcomes[0];
    expect(held && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

    if (held && VerifiedYardOutcomes.$is("KeptYard")(held)) {
      expect(held.reason).toBe("unreadable-slice-cap-exceeded");
      expect(held.observedCount).toBe(0);
    }

    // (a2) Mixed yard: 30 synthetic + 10 real-VIN priors where 4/10 (40% > 30%) real-VIN priors lose VINs -> held cleanly.
    const mixedPriors = [
      ...Array.from({ length: 30 }, (_, i) =>
        makeVehicle(yard, {
          vin: `~nv1:calton:yard-1:SYN-${i}:g1`,
          stockNumber: `SYN-${i}`,
          year: 2012,
          make: "Toyota",
          model: "Camry",
        }),
      ),
      ...prior60.slice(0, 10),
    ];

    const mixedRows: Row[] = [
      ...Array.from({ length: 30 }, (_, i) => ({
        vin: "",
        stock: `SYN-${i}`,
        year: 2012,
        make: "Toyota",
        model: "Camry",
      })),
      ...prior60.slice(0, 10).map((pv, i) => ({
        vin: i < 4 ? "N/A" : pv.vin,
        stock: pv.stockNumber,
        year: pv.year,
        make: pv.make,
        model: pv.model,
      })),
    ];

    const mixedHeld = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-vin-outage-mixed",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": { cars: mixedRows, claimedTotal: 40 },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, mixedPriors.length]]),
          priorVehiclesByYard: new Map([[yard.code, mixedPriors]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(mixedHeld)).toBe(true);

    // (b) 1 live real-VIN car (including decoded make RAM vs raw sourceMake Dodge) reading N/A for one night
    // keeps its prior real VIN cleanly with 0 synthetic replacements and 0 false arrivals.
    const singleRealVin = "1C6RR7LT0JS000001";

    const prior7 = [
      ...prior60.slice(0, 6),
      makeVehicle(yard, {
        vin: singleRealVin,
        stockNumber: "R9",
        year: 2018,
        make: "RAM",
        sourceMake: "Dodge",
        model: "1500",
      }),
    ];

    const oneLostStore = createInMemoryPartStore();

    const oneLostRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-vin-lost-one",
        cursor: null,
        partStore: oneLostStore,
        transports: jsonTransport({
          "https://yard.example/yard-1": {
            cars: [
              ...prior60.slice(0, 6).map((pv) => ({
                vin: pv.vin,
                stock: pv.stockNumber,
                year: pv.year,
                make: pv.make,
                model: pv.model,
              })),
              { vin: "N/A", stock: "r9", year: 2018, make: "Dodge", model: "Ram 1500" },
            ],
            claimedTotal: 7,
          },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, prior7.length]]),
          priorVehiclesByYard: new Map([[yard.code, prior7]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(oneLostRes)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(oneLostRes)) return;

    const pub7 = (
      await Effect.runPromise(
        Effect.forEach(oneLostRes.vehicleParts, (ref) =>
          EngineProgress.readVehiclePart(oneLostStore, ref),
        ),
      )
    ).flat();

    expect(pub7).toHaveLength(6);
    expect(pub7.some((e) => VehicleKey.isSynthetic(e.vehicle.vin))).toBe(false);

    const out7 = oneLostRes.outcomes[0];
    expect(out7 && VerifiedYardOutcomes.$is("AcceptedYard")(out7)).toBe(true);

    if (out7 && VerifiedYardOutcomes.$is("AcceptedYard")(out7)) {
      expect(out7.observedCount).toBe(6);
      expect(out7.keptVehicles.map((k) => k.vin)).toEqual([singleRealVin]);
      expect(out7.unsettledShareRatio).toBeCloseTo(1 / 7, 5);
    }
  });

  test("held duplicate IDs count uncovered rows toward the 30% not-read cap (20 normal + 20 TBD holds yard at 50%)", async () => {
    const yard = makeYard("yard-1");

    const prior40 = Array.from({ length: 40 }, (_, i) =>
      makeVehicle(yard, {
        vin: `~nv1:calton:yard-1:G-${i}:g2`,
        stockNumber: `G-${i}`,
        year: 2010,
        make: "Honda",
        model: "Civic",
      }),
    );

    const halfTbd: Row[] = [
      ...Array.from({ length: 20 }, (_, i) => ({
        vin: "",
        stock: `G-${i}`,
        year: 2010,
        make: "Honda",
        model: "Civic",
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        vin: "",
        stock: "TBD",
        year: 1990 + i,
        make: "Honda",
        model: "Civic",
      })),
    ];

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-dup-tbd-cap",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": { cars: halfTbd, claimedTotal: 40 },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, prior40.length]]),
          priorVehiclesByYard: new Map([[yard.code, prior40]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res)) return;

    const held = res.outcomes[0];
    expect(held && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

    if (held && VerifiedYardOutcomes.$is("KeptYard")(held)) {
      expect(held.reason).toBe("unreadable-slice-cap-exceeded");
      expect(held.detail).toContain("50.0%");
    }
  });

  test("overlapping pages repeating the same conflicting pairs across chunks deduplicate distinct conflicting facts without double-counting", async () => {
    const yard = makeYard("yard-1");

    const good12: Row[] = Array.from({ length: 12 }, (_, i) => ({
      vin: "",
      stock: `G-${i}`,
      year: 2010,
      make: "Honda",
      model: "Civic",
    }));

    const pairD: Row[] = [
      { vin: "", stock: "D", row: "1" },
      { vin: "", stock: "D", row: "2" },
    ];

    const pairE: Row[] = [
      { vin: "", stock: "E", row: "1" },
      { vin: "", stock: "E", row: "2" },
    ];

    const definition = makeSource({
      yards: [yard],
      identityMode: "vin-or-yard-id",
      maxPagesPerChunk: 1,
      pages: [
        { key: "p1", url: "https://yard.example/p1", yardCode: yard.code },
        { key: "p2", url: "https://yard.example/p2", yardCode: yard.code },
      ],
    });

    const transports = jsonTransport({
      "https://yard.example/p1": { cars: [...good12, ...pairD, ...pairE], claimedTotal: 16 },
      "https://yard.example/p2": { cars: [...pairD, ...pairE], claimedTotal: 16 },
    });

    const store = createInMemoryPartStore();

    const c1 = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "r-overlap-conflict",
        cursor: null,
        partStore: store,
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(c1)).toBe(true);

    if (!ChunkRunOutcome.$is("Continue")(c1)) return;

    const c2 = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "r-overlap-conflict",
        cursor: c1.cursor,
        partStore: store,
        transports,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(c2)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(c2)) return;

    const out = c2.outcomes[0];
    expect(out && VerifiedYardOutcomes.$is("AcceptedYard")(out)).toBe(true);

    if (out && VerifiedYardOutcomes.$is("AcceptedYard")(out)) {
      expect(out.observedCount).toBe(12);
      expect(out.unsettledShareRatio).toBeCloseTo(4 / 16, 5);
    }

    expect(
      c2.diagnostics.warnings.some((w) => w.includes('"D"') && w.includes("2 conflicting rows")),
    ).toBe(true);
    expect(
      c2.diagnostics.warnings.some((w) => w.includes('"E"') && w.includes("2 conflicting rows")),
    ).toBe(true);
  });

  test("vin-only mode trims padded VINs on enrichment conflict items so prior car is preserved", async () => {
    const yard = makeYard("yard-1");
    const targetVin = "1HGCM82633A004352";

    const goodVins = Array.from({ length: 6 }, (_, i) => `1HGCM82633A00500${i}`);

    const priorVehicles = [
      ...goodVins.map((vin, i) => makeVehicle(yard, { vin, stockNumber: `G-${i}` })),
      makeVehicle(yard, { vin: targetVin, stockNumber: "OLD-STK" }),
    ];

    const definition: SourceDefinition<Row, undefined> = {
      ...makeSource({ yards: [yard], identityMode: "vin-only" }),
      read: (page, body) => {
        const parsed = decodePayload(PageBody.readText(body));

        return {
          cars: parsed.cars.map((row, idx) => ({
            yardCode: page.yardCode ?? yard.code,
            identityKey: row.stock?.trim() || `row-${idx}`,
            row,
          })),
          enrichmentDiscrepancies: [
            {
              yardCode: yard.code,
              stockNumber: "",
              vin: `  ${targetVin.toLowerCase()}  `,
              year: 2018,
              make: "Toyota",
              model: "Camry",
              kind: "conflict",
              detail: "Padded VIN enrichment conflict.",
            },
          ],
        };
      },
    };

    const res = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "r-padded-vin-conflict",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": {
            cars: goodVins.map((vin, i) => ({ vin, stock: `G-${i}` })),
          },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[yard.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res)) return;

    const out = res.outcomes[0];
    expect(out && VerifiedYardOutcomes.$is("AcceptedYard")(out)).toBe(true);

    if (out && VerifiedYardOutcomes.$is("AcceptedYard")(out)) {
      expect(out.keptVehicles.map((k) => k.vin)).toEqual([targetVin]);
    }
  });

  test("conflicting duplicate synthetic rows with a matching live real-VIN prior keep the real VIN and feed the real-VIN loss guard", async () => {
    const yard = makeYard("yard-1");
    const singleRealVin = "1C6RR7LT0JS000001";

    const prior10 = Array.from({ length: 10 }, (_, i) =>
      makeVehicle(yard, {
        vin: `1HGCM82633A00${String(6000 + i)}`,
        stockNumber: `R-${i}`,
        year: 2010,
        make: "Honda",
        model: "Civic",
      }),
    );

    // (a) Single real-VIN prior (decoded make RAM vs raw sourceMake Dodge) loses its VIN
    // and collides as 2 conflicting rows on the same stock: keeps the real-VIN prior with no double count.
    const prior7 = [
      ...prior10.slice(0, 6),
      makeVehicle(yard, {
        vin: singleRealVin,
        stockNumber: "R9",
        year: 2018,
        make: "RAM",
        sourceMake: "Dodge",
        model: "1500",
      }),
    ];

    const singleStore = createInMemoryPartStore();

    const singleRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-dup-real-vin-single",
        cursor: null,
        partStore: singleStore,
        transports: jsonTransport({
          "https://yard.example/yard-1": {
            cars: [
              ...prior10.slice(0, 6).map((pv) => ({
                vin: pv.vin,
                stock: pv.stockNumber,
                year: pv.year,
                make: pv.make,
                model: pv.model,
              })),
              { vin: "N/A", stock: "r9", year: 2018, make: "Dodge", model: "Ram 1500", row: "1" },
              { vin: "N/A", stock: "R9", year: 2018, make: "Dodge", model: "Ram 1500", row: "2" },
            ],
            claimedTotal: 8,
          },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, prior7.length]]),
          priorVehiclesByYard: new Map([[yard.code, prior7]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(singleRes)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(singleRes)) return;

    const published = (
      await Effect.runPromise(
        Effect.forEach(singleRes.vehicleParts, (ref) =>
          EngineProgress.readVehiclePart(singleStore, ref),
        ),
      )
    ).flat();

    expect(published).toHaveLength(6);
    expect(published.some((e) => VehicleKey.isSynthetic(e.vehicle.vin))).toBe(false);

    const singleOut = singleRes.outcomes[0];
    expect(singleOut && VerifiedYardOutcomes.$is("AcceptedYard")(singleOut)).toBe(true);

    if (singleOut && VerifiedYardOutcomes.$is("AcceptedYard")(singleOut)) {
      expect(singleOut.observedCount).toBe(6);
      expect(singleOut.keptVehicles.map((k) => k.vin)).toEqual([singleRealVin]);
      expect(singleOut.unsettledShareRatio).toBeCloseTo(2 / 8, 5);
    }

    expect(
      singleRes.diagnostics.warnings.some((w) => w.includes("1 VIN-less row(s) matched live")),
    ).toBe(true);

    // (b) Yard-wide / mixed-yard real-VIN loss with conflicting duplicates:
    // 30 synthetic + 10 real priors; 4 real priors lose VINs as 2 conflicting rows each (8/44 = 18.2% overall <= 30%),
    // so only the real-VIN loss guard (4/10 = 40% > 30%) catches it and holds the yard.
    const mixedPriors = [
      ...Array.from({ length: 30 }, (_, i) =>
        makeVehicle(yard, {
          vin: `~nv1:calton:yard-1:SYN-${i}:g1`,
          stockNumber: `SYN-${i}`,
          year: 2012,
          make: "Toyota",
          model: "Camry",
        }),
      ),
      ...prior10,
    ];

    const mixedRows: Row[] = [
      ...Array.from({ length: 30 }, (_, i) => ({
        vin: "",
        stock: `SYN-${i}`,
        year: 2012,
        make: "Toyota",
        model: "Camry",
      })),
      ...prior10.slice(0, 4).flatMap((pv) => [
        {
          vin: "N/A",
          stock: pv.stockNumber,
          year: pv.year,
          make: pv.make,
          model: pv.model,
          row: "1",
        },
        {
          vin: "N/A",
          stock: pv.stockNumber,
          year: pv.year,
          make: pv.make,
          model: pv.model,
          row: "2",
        },
      ]),
      ...prior10.slice(4).map((pv) => ({
        vin: pv.vin,
        stock: pv.stockNumber,
        year: pv.year,
        make: pv.make,
        model: pv.model,
      })),
    ];

    const mixedRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-dup-real-vin-yard-wide",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": { cars: mixedRows, claimedTotal: 44 },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, mixedPriors.length]]),
          priorVehiclesByYard: new Map([[yard.code, mixedPriors]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(mixedRes)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(mixedRes)) return;

    const held = mixedRes.outcomes[0];
    expect(held && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

    if (held && VerifiedYardOutcomes.$is("KeptYard")(held)) {
      expect(held.reason).toBe("unreadable-slice-cap-exceeded");
      expect(held.detail).toContain("Real-VIN loss share 40.0% (4/10) > 30%");
    }

    // (c) Two live real-VIN priors sharing one stock number both lose VINs and collide under that stock:
    // both match `facts` and increment `keptLostVin` (2/5 = 40% > 30%), holding the yard cleanly
    // even when synthetic cars keep the overall unsettled share below 30% (2/15 = 13.3%).
    const sharedSynth10 = Array.from({ length: 10 }, (_, i) =>
      makeVehicle(yard, {
        vin: `~nv1:calton:yard-1:SSYN-${i}:g1`,
        stockNumber: `SSYN-${i}`,
        year: 2012,
        make: "Toyota",
        model: "Camry",
      }),
    );

    const sharedStockPriors = [
      ...sharedSynth10,
      ...prior10.slice(0, 3),
      makeVehicle(yard, {
        vin: "1HGCM82633A007001",
        stockNumber: "SHARED-1",
        year: 2010,
        make: "Honda",
        model: "Civic",
      }),
      makeVehicle(yard, {
        vin: "1FAHP3FN8AW007002",
        stockNumber: "SHARED-1",
        year: 2015,
        make: "Ford",
        model: "Focus",
      }),
    ];

    const sharedRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-dup-real-vin-shared-stock",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": {
            cars: [
              ...sharedSynth10.map((pv) => ({
                vin: "",
                stock: pv.stockNumber,
                year: pv.year,
                make: pv.make,
                model: pv.model,
              })),
              ...prior10.slice(0, 3).map((pv) => ({
                vin: pv.vin,
                stock: pv.stockNumber,
                year: pv.year,
                make: pv.make,
                model: pv.model,
              })),
              { vin: "N/A", stock: "SHARED-1", year: 2010, make: "Honda", model: "Civic" },
              { vin: "N/A", stock: "SHARED-1", year: 2015, make: "Ford", model: "Focus" },
            ],
            claimedTotal: 15,
          },
        }),
        priorState: {
          priorCountsByYard: new Map([[yard.code, sharedStockPriors.length]]),
          priorVehiclesByYard: new Map([[yard.code, sharedStockPriors]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(sharedRes)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(sharedRes)) {
      const heldShared = sharedRes.outcomes[0];
      expect(heldShared && VerifiedYardOutcomes.$is("KeptYard")(heldShared)).toBe(true);

      if (heldShared && VerifiedYardOutcomes.$is("KeptYard")(heldShared)) {
        expect(heldShared.reason).toBe("unreadable-slice-cap-exceeded");
        expect(heldShared.detail).toContain("Real-VIN loss share 40.0% (2/5) > 30%");
      }
    }
  });

  test("same-page repeated placeholder IDs count separately while overlapping cross-page duplicates still dedupe", async () => {
    const yard = makeYard("yard-1");

    const good20: Row[] = Array.from({ length: 20 }, (_, i) => ({
      vin: "",
      stock: `G-${i}`,
      year: 2010,
      make: "Honda",
      model: "Civic",
    }));

    // (a) 20 identical placeholder rows on one page must count as 20 unsettled rows (50% > 30%), not collapse to 1.
    const identicalTbd20: Row[] = Array.from({ length: 20 }, () => ({
      vin: "",
      stock: "TBD",
      year: 2010,
      make: "Honda",
      model: "Civic",
      row: null,
      availableDate: null,
    }));

    const identicalRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-same-page-identical-tbd",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": { cars: [...good20, ...identicalTbd20], claimedTotal: 40 },
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(identicalRes)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(identicalRes)) {
      const held = identicalRes.outcomes[0];
      expect(held && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.reason).toBe("unreadable-slice-cap-exceeded");
        expect(held.detail).toContain("50.0%");
      }
    }

    // (b) 10 identical Civics + 10 identical Focuses sharing placeholder ID on one page count as 20 unsettled (50%), not 2.
    const twoGroupsTbd20: Row[] = [
      ...Array.from({ length: 10 }, () => ({
        vin: "",
        stock: "TBD",
        year: 2010,
        make: "Honda",
        model: "Civic",
        row: null,
      })),
      ...Array.from({ length: 10 }, () => ({
        vin: "",
        stock: "TBD",
        year: 2011,
        make: "Ford",
        model: "Focus",
        row: null,
      })),
    ];

    const groupedRes = await Effect.runPromise(
      runEngineChunk({
        definition: makeSource({ yards: [yard], identityMode: "vin-or-yard-id" }),
        day: DAY,
        runId: "r-same-page-grouped-tbd",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: jsonTransport({
          "https://yard.example/yard-1": { cars: [...good20, ...twoGroupsTbd20], claimedTotal: 40 },
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(groupedRes)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(groupedRes)) {
      const held = groupedRes.outcomes[0];
      expect(held && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.reason).toBe("unreadable-slice-cap-exceeded");
        expect(held.detail).toContain("50.0%");
      }
    }

    // (c) Cross-page overlap of 2 identical same-page placeholder rows dedupes back to 2 (not 4).
    const pairTbd: Row[] = [
      { vin: "", stock: "TBD", year: 2010, make: "Honda", model: "Civic", row: null },
      { vin: "", stock: "TBD", year: 2010, make: "Honda", model: "Civic", row: null },
    ];

    const overlapDef = makeSource({
      yards: [yard],
      identityMode: "vin-or-yard-id",
      maxPagesPerChunk: 1,
      pages: [
        { key: "p1", url: "https://yard.example/p1", yardCode: yard.code },
        { key: "p2", url: "https://yard.example/p2", yardCode: yard.code },
      ],
    });

    const overlapTransports = jsonTransport({
      "https://yard.example/p1": { cars: [...good20.slice(0, 12), ...pairTbd], claimedTotal: 14 },
      "https://yard.example/p2": { cars: [...pairTbd], claimedTotal: 14 },
    });

    const overlapStore = createInMemoryPartStore();

    const c1 = await Effect.runPromise(
      runEngineChunk({
        definition: overlapDef,
        day: DAY,
        runId: "r-cross-page-tbd-dedupe",
        cursor: null,
        partStore: overlapStore,
        transports: overlapTransports,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(c1)).toBe(true);

    if (!ChunkRunOutcome.$is("Continue")(c1)) return;

    const c2 = await Effect.runPromise(
      runEngineChunk({
        definition: overlapDef,
        day: DAY,
        runId: "r-cross-page-tbd-dedupe",
        cursor: c1.cursor,
        partStore: overlapStore,
        transports: overlapTransports,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(c2)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(c2)) return;

    const out = c2.outcomes[0];
    expect(out && VerifiedYardOutcomes.$is("AcceptedYard")(out)).toBe(true);

    if (out && VerifiedYardOutcomes.$is("AcceptedYard")(out)) {
      expect(out.observedCount).toBe(12);
      expect(out.unsettledShareRatio).toBeCloseTo(2 / 14, 5);
    }

    expect(
      c2.diagnostics.warnings.some((w) => w.includes('"TBD"') && w.includes("2 conflicting rows")),
    ).toBe(true);
  });
});
