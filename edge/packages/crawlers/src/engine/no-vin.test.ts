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

    // Multi-chunk test: page 1 has "SB111236" + "STK-A", page 2 has "sb111236" + "STK-B".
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
          { vin: "", stock: "STK-A", year: 2018, make: "Honda", model: "Civic" },
        ],
      },
      "https://yard.example/p2": {
        cars: [
          { vin: "", stock: "  sb111236 ", year: 2016, make: "Honda", model: "Accord" },
          { vin: "", stock: "STK-B", year: 2019, make: "Toyota", model: "Camry" },
        ],
        claimedTotal: 4,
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
      "~nv1:calton:yard-1:STK-A:g1",
      "~nv1:calton:yard-1:STK-B:g1",
    ]);
    expect(published.some((e) => e.vehicle.vin.includes("SB111236"))).toBe(false);
    expect(chunk2.counts.accepted).toBe(2);
    expect(chunk2.counts.duplicates).toBe(2);
    expect(
      chunk2.diagnostics.warnings.some(
        (w) => w.includes("SB111236") && w.includes("yard-1") && w.includes("2 conflicting rows"),
      ),
    ).toBe(true);

    const outcome = chunk2.outcomes[0];
    expect(outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.observedCount).toBe(2);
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

    // p1 has sparse sighting of SAME-1 and rich sighting of SAME-2, plus DIFF-ROW at row A1.
    // p2 repeats SAME-1 with richer fields (photo/color/engine/trim), repeats SAME-2 sparsely,
    // and repeats DIFF-ROW at row B9 (differing fact -> conflict).
    const transports = jsonTransport({
      "https://yard.example/p1": {
        cars: [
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
      makeVehicle(yard, { vin: "~nv1:calton:yard-1:OK-1:g1", stockNumber: "OK-1" }),
      makeVehicle(yard, { vin: "~nv1:calton:yard-1:OK-2:g1", stockNumber: "OK-2" }),
      makeVehicle(yard, { vin: "~nv1:calton:yard-1:OK-3:g1", stockNumber: "OK-3" }),
    ];

    const transports = jsonTransport({
      "https://yard.example/yard-1": {
        cars: [
          { vin: "", stock: "MOVED-1", row: "A1" },
          { vin: "", stock: "MOVED-1", row: "B2" },
          { vin: "", stock: "OK-1" },
          { vin: "", stock: "OK-2" },
          { vin: "", stock: "OK-3" },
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
      expect(outcome.observedCount).toBe(3);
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
});
