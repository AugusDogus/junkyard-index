import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { Effect, Result, Schema } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import {
  EngineProgress,
  PartStoreError,
  createInMemoryPartStore,
  type EngineCursorEnvelope,
  type EnginePartStore,
} from "./progress.ts";
import {
  PageBody,
  SecondReadPassedVerdict,
  VehicleResult,
  documentedOverride,
  type CensusVehicle,
  type PageRequest,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import { createHttpTransportAdapter } from "./transport.ts";

/**
 * Tear stateful model test for the unified crawler engine core.
 *
 * Host: real `runEngineChunk` + real `createHttpTransportAdapter` + controllable
 * fake site and R2 part store.
 * Model: independent plain ground truth of each yard's prior inventory, current
 * lot, and what pages were actually served, using ZERO engine helper code.
 */

type ServeMode = "full" | "short" | "empty" | "repeated" | "stale" | "wrong_host";

type FailMode = "403" | "404" | "429" | "timeout" | "hang" | "truncated";

type MutateKind = "add_one" | "remove_one" | "move_row" | "big_drift";

type Act =
  | { readonly op: "step_serve"; readonly mode: ServeMode }
  | { readonly op: "step_fail"; readonly mode: FailMode }
  | { readonly op: "mutate_yard"; readonly yardCode: string; readonly kind: MutateKind }
  | { readonly op: "crash_and_resume" }
  | { readonly op: "overlapping_attempt" }
  | { readonly op: "advance_clock"; readonly kind: "chunk_budget" | "lifetime" }
  | { readonly op: "lose_r2_write" }
  | { readonly op: "finish_healthy" };

interface PlainCar {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stock: string;
  readonly row: string;
  readonly yardCode: string;
  readonly partKey: string;
  readonly priorDate: string;
}

interface PublishedYardSnap {
  readonly status: "AcceptedYard" | "KeptYard";
  readonly code: string;
  readonly reason: string | null;
  readonly observedCount: number | null;
  readonly publishedVins: readonly string[];
  readonly keptVins: readonly string[];
  readonly provedGoneVins: readonly string[];
}

interface Snap {
  readonly terminal: "running" | "Complete" | "Failed" | "RetryLater" | "Defer" | "PartStoreError";
  readonly stepsTaken: number;
  readonly totalChunks: number;
  readonly restartsSeen: number;
  readonly healthyRun: boolean;
  readonly overlapIsolated: boolean;
  readonly sawR2Loss: boolean;
  readonly sawCrashResume: boolean;
  readonly sawStale: boolean;
  readonly sawSecondReadPassed: boolean;
  readonly priorByYard: Readonly<Record<string, readonly PlainCar[]>>;
  readonly servedVinsByYard: Readonly<Record<string, readonly string[]>>;
  readonly incompletePartsByYard: Readonly<Record<string, readonly string[]>>;
  readonly visitedYards: readonly string[];
  readonly outcomes: readonly PublishedYardSnap[];
  readonly allPublishedPairs: readonly { readonly yardCode: string; readonly vin: string }[];
  readonly lastError: string | null;
}

interface ModelState {
  actionsTaken: number;
}

const YARD_CODES = ["yard-a", "yard-b"] as const;
const BASE_TIME_MS = Date.parse("2026-12-27T06:00:00.000Z");

// Deterministic, valid 17-char VINs (no I, O, Q; valid structure).
const VALID_VINS = [
  "1HGCM82633A100001",
  "1HGCM82633A100002",
  "1HGCM82633A100003",
  "1HGCM82633A100004",
  "1HGCM82633A100005",
  "1HGCM82633A100006",
  "1FAHP3F20GL200001",
  "1FAHP3F20GL200002",
  "1FAHP3F20GL200003",
  "1FAHP3F20GL200004",
  "1FAHP3F20GL200005",
  "1FAHP3F20GL200006",
  "2T1BURHE0JC300001",
  "2T1BURHE0JC300002",
  "2T1BURHE0JC300003",
  "2T1BURHE0JC300004",
] as const;

function makeYardDef(code: string): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "Tear Model",
    address: "100 Main St",
    city: "Joliet",
    state: "IL",
    stateName: "Illinois",
    postalCode: "60431",
    lat: 41.5,
    lng: -88.0,
    websiteUrl: `https://site.test/${code}`,
    phone: null,
    email: null,
    service: { kind: "self_service" },
    initialMinimumCount: 0,
  };
}

const FakePagePayloadSchema = Schema.fromJsonString(
  Schema.Struct({
    cars: Schema.Array(
      Schema.Struct({
        vin: Schema.String,
        year: Schema.Int,
        make: Schema.String,
        model: Schema.String,
        stock: Schema.String,
        row: Schema.String,
        yardCode: Schema.String,
        partKey: Schema.String,
        priorDate: Schema.String,
      }),
    ),
    hasNext: Schema.optionalKey(Schema.Boolean),
    claimedTotal: Schema.optionalKey(Schema.Int),
    confirmedEmpty: Schema.optionalKey(Schema.Boolean),
  }),
);

const decodeFakePage = Schema.decodeUnknownSync(FakePagePayloadSchema);

function toCensus(car: PlainCar, yard: YardDefinition): CensusVehicle {
  return {
    source: "pickers",
    vin: car.vin,
    year: car.year,
    make: car.make,
    model: car.model,
    color: "BLUE",
    stockNumber: car.stock,
    imageUrl: null,
    availableDate: car.priorDate,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.state,
    stateAbbr: yard.state,
    lat: yard.lat ?? 41.5,
    lng: yard.lng ?? -88.0,
    section: "A",
    row: car.row,
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

interface EngineHarness {
  readonly bug: string | undefined;
  readonly yards: readonly YardDefinition[];
  readonly priorByYard: Map<string, PlainCar[]>;
  readonly lotByYard: Map<string, PlainCar[]>;
  readonly servedVinsByYard: Map<string, Set<string>>;
  readonly incompletePartsByYard: Map<string, Set<string>>;
  readonly visitedYards: Set<string>;
  readonly partStore: ReturnType<typeof createInMemoryPartStore>;
  cursor: EngineCursorEnvelope | null;
  clockMs: number;
  nextServeMode: ServeMode;
  nextFailMode: FailMode | null;
  nextFailRemaining: number;
  dropNextR2Write: boolean;
  healthyRun: boolean;
  overlapIsolated: boolean;
  sawR2Loss: boolean;
  sawCrashResume: boolean;
  sawStale: boolean;
  sawSecondReadPassed: boolean;
  restartsSeen: number;
  totalChunks: number;
  stepsTaken: number;
  terminal: Snap["terminal"];
  outcomes: PublishedYardSnap[];
  allPublishedPairs: { readonly yardCode: string; readonly vin: string }[];
  lastError: string | null;
  extraVinSeq: number;
}

function createInitialHarness(bug: string | undefined): EngineHarness {
  const yards = YARD_CODES.map((c) => makeYardDef(c));
  const priorByYard = new Map<string, PlainCar[]>();
  const lotByYard = new Map<string, PlainCar[]>();

  // 6 prior cars per yard across 2 pages (3 per page), no shared VINs.
  for (let yi = 0; yi < YARD_CODES.length; yi += 1) {
    const code = YARD_CODES[yi];

    if (code === undefined) continue;
    const cars: PlainCar[] = [];

    for (let i = 0; i < 6; i += 1) {
      const vin = VALID_VINS[yi * 6 + i];

      if (vin === undefined) continue;

      cars.push({
        vin,
        year: 2018 + (i % 3),
        make: i < 3 ? "HONDA" : "FORD",
        model: i < 3 ? "CIVIC" : "FOCUS",
        stock: `STK-${yi}-${i}`,
        row: `R${i + 1}`,
        yardCode: code,
        partKey: "__yard__",
        priorDate: "2026-12-20",
      });
    }

    priorByYard.set(code, cars);
    lotByYard.set(
      code,
      cars.map((c) => ({ ...c })),
    );
  }

  return {
    bug,
    yards,
    priorByYard,
    lotByYard,
    servedVinsByYard: new Map(YARD_CODES.map((c) => [c, new Set<string>()])),
    incompletePartsByYard: new Map(YARD_CODES.map((c) => [c, new Set<string>()])),
    visitedYards: new Set(),
    partStore: createInMemoryPartStore(),
    cursor: null,
    clockMs: BASE_TIME_MS,
    nextServeMode: "full",
    nextFailMode: null,
    nextFailRemaining: 0,
    dropNextR2Write: false,
    healthyRun: true,
    overlapIsolated: true,
    sawR2Loss: false,
    sawCrashResume: false,
    sawStale: false,
    sawSecondReadPassed: false,
    restartsSeen: 0,
    totalChunks: 0,
    stepsTaken: 0,
    terminal: "running",
    outcomes: [],
    allPublishedPairs: [],
    lastError: null,
    extraVinSeq: 12,
  };
}

function buildSourceDef(h: EngineHarness): SourceDefinition<PlainCar, undefined> {
  return {
    source: "pickers",
    yards: { kind: "static", yards: h.yards },
    site: {
      baseUrl: "https://site.test",
      platform: "tear-sim",
      transport: "http",
      limits: {
        maxPagesPerChunk: documentedOverride(
          1,
          "Step one page per Tear action for fine interleaving.",
        ),
        spacingMs: documentedOverride(0, "Deterministic virtual clock needs zero spacing."),
        requestTimeoutMs: documentedOverride(5_000, "Fast timeout for hang/timeout actions."),
      },
    },
    pagination: { kind: "paged-list", closingScope: "full-yard" },
    start: () => ({
      pages: h.yards.map((y): PageRequest => ({
        key: `${y.code}:p1`,
        kind: "listing",
        url: `https://site.test/${y.code}/p1`,
        expectedMime: "application/json",
        yardCode: y.code,
      })),
      initialState: undefined,
    }),
    read: async (page, body) => {
      const parsed = decodeFakePage(await PageBody.readText(body));

      const yardCode = page.yardCode ?? "yard-a";

      const next: PageRequest[] =
        parsed.hasNext === true
          ? [
              {
                key: `${yardCode}:p2`,
                kind: "listing",
                url: `https://site.test/${yardCode}/p2`,
                expectedMime: "application/json",
                yardCode,
              },
            ]
          : [];

      return {
        cars: parsed.cars.map((car) => ({
          yardCode: car.yardCode,
          identityKey: car.vin,
          row: car,
        })),
        next,
        claimedTotal:
          parsed.claimedTotal !== undefined
            ? { scope: "yard", count: parsed.claimedTotal }
            : undefined,
        empty: parsed.confirmedEmpty ? { kind: "confirmed-empty" } : undefined,
      };
    },
    toVehicle: (row, yard) => VehicleResult.accepted(toCensus(row, yard)),
  };
}

function buildFakeFetch(h: EngineHarness) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof URL ? input.href : input;
    const match = /https:\/\/site\.test\/([^/]+)\/p(\d+)/u.exec(url);
    const yardCode = match?.[1] ?? "yard-a";
    const pageNum = Number(match?.[2] ?? "1");
    const headers = new Headers(init?.headers);
    const isNoCache = headers.get("cache-control") === "no-cache";

    const failMode = h.nextFailRemaining > 0 ? h.nextFailMode : null;

    if (failMode !== null) {
      h.nextFailRemaining -= 1;

      if (h.nextFailRemaining <= 0) h.nextFailMode = null;

      if (failMode !== "429") h.incompletePartsByYard.get(yardCode)?.add("__yard__");

      if (failMode === "403") return new Response("forbidden", { status: 403 });

      if (failMode === "404") return new Response("not found", { status: 404 });

      if (failMode === "429") {
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "120" },
        });
      }

      if (failMode === "timeout") throw new Error("Simulated socket timeout");

      if (failMode === "hang") {
        // Respect virtual clock by advancing clock past chunk budget on hang.
        h.clockMs += 190_000;
        throw new Error("Simulated hang past budget");
      }

      // truncated: oversized body beyond 4 MiB default cap.
      return new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const mode = isNoCache ? "full" : h.nextServeMode;
    h.nextServeMode = "full";
    const lot = h.lotByYard.get(yardCode) ?? [];
    const p1Cars = lot.slice(0, 3);
    const p2Cars = lot.slice(3);
    const pageCars = pageNum === 1 ? p1Cars : p2Cars;

    if (mode === "wrong_host") {
      h.incompletePartsByYard.get(yardCode)?.add("__yard__");

      const res = new Response(JSON.stringify({ cars: pageCars }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

      Object.defineProperty(res, "url", { value: "https://evil-redirect.test/login" });

      return res;
    }

    if (mode === "stale") {
      h.sawStale = true;

      return new Response(JSON.stringify({ cars: [] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cf-cache-status": "STALE",
          age: "900",
        },
      });
    }

    h.visitedYards.add(yardCode);

    if (mode === "empty") {
      h.incompletePartsByYard.get(yardCode)?.add("__yard__");

      return new Response(JSON.stringify({ cars: [], hasNext: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (mode === "short") {
      h.incompletePartsByYard.get(yardCode)?.add("__yard__");
      const subset = pageCars.slice(0, 1);

      for (const c of subset) h.servedVinsByYard.get(yardCode)?.add(c.vin);

      return new Response(
        JSON.stringify({ cars: subset, hasNext: pageNum === 1, claimedTotal: lot.length }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (mode === "repeated") {
      if (pageNum > 1 && p2Cars.length > 0) h.incompletePartsByYard.get(yardCode)?.add("__yard__");

      for (const c of p1Cars) h.servedVinsByYard.get(yardCode)?.add(c.vin);

      return new Response(
        JSON.stringify({ cars: p1Cars, hasNext: pageNum === 1, claimedTotal: lot.length }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    for (const c of pageCars) h.servedVinsByYard.get(yardCode)?.add(c.vin);

    return new Response(
      JSON.stringify({
        cars: pageCars,
        hasNext: pageNum === 1 && p2Cars.length > 0,
        claimedTotal: lot.length,
        confirmedEmpty: lot.length === 0,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

function wrapPartStore(h: EngineHarness): EnginePartStore {
  return {
    putBytes: (key, bytes) => {
      if (h.dropNextR2Write) {
        h.dropNextR2Write = false;
        h.sawR2Loss = true;

        return Effect.fail(
          new PartStoreError({
            key,
            operation: "put",
            message: "Simulated lost R2 write.",
          }),
        );
      }

      return h.partStore.putBytes(key, bytes);
    },
    getBytes: (key) => h.partStore.getBytes(key),
  };
}

async function runOneChunk(h: EngineHarness): Promise<void> {
  if (h.terminal === "Complete" || h.terminal === "Failed") return;

  const priorCountsByYard = new Map<string, number>();
  const priorVehiclesByYard = new Map<string, readonly CensusVehicle[]>();

  for (const yard of h.yards) {
    const cars = h.priorByYard.get(yard.code) ?? [];
    priorCountsByYard.set(yard.code, cars.length);
    priorVehiclesByYard.set(
      yard.code,
      cars.map((c) => toCensus(c, yard)),
    );
  }

  const adapter = createHttpTransportAdapter(buildFakeFetch(h));

  const res = await Effect.runPromise(
    Effect.result(
      runEngineChunk({
        definition: buildSourceDef(h),
        day: "2026-12-27",
        runId: "tear-run-1",
        cursor: h.cursor === null ? null : structuredClone(h.cursor),
        partStore: wrapPartStore(h),
        transports: { adapters: new Map([["http", adapter]]) },
        priorState: { priorCountsByYard, priorVehiclesByYard },
        now: () => h.clockMs,
        sleep: (ms) =>
          Effect.sync(() => {
            h.clockMs += ms;
          }),
      }),
    ),
  );

  h.totalChunks += 1;

  if (Result.isFailure(res)) {
    h.terminal = "PartStoreError";
    h.lastError = res.failure.message;

    return;
  }

  const outcome = res.success;

  if (outcome.diagnostics.restartedFromExpiry) {
    h.restartsSeen += 1;

    // Reset served tracking when lifetime restarts cleanly from page 1.
    for (const s of h.incompletePartsByYard.values()) s.clear();
  }

  if (ChunkRunOutcome.$is("Continue")(outcome)) {
    h.cursor = outcome.cursor;
    h.terminal = "running";

    return;
  }

  if (ChunkRunOutcome.$is("Defer")(outcome)) {
    h.cursor = outcome.cursor;
    h.clockMs += outcome.deferMs;
    h.terminal = "Defer";

    return;
  }

  if (ChunkRunOutcome.$is("RetryLater")(outcome)) {
    h.cursor = outcome.cursor;
    h.clockMs += outcome.retryAfterMs;
    h.terminal = "RetryLater";
    h.outcomes = summarizeOutcomes(outcome.outcomes, new Map());

    // When all yards were kept, RetryLater starts a fresh pass from page 1.
    if (outcome.outcomes.length > 0) {
      for (const s of h.incompletePartsByYard.values()) s.clear();

      for (const s of h.servedVinsByYard.values()) s.clear();
      h.visitedYards.clear();
    }

    return;
  }

  if (ChunkRunOutcome.$is("Failed")(outcome)) {
    h.cursor = outcome.cursor;
    h.terminal = "Failed";
    h.lastError = outcome.reason;
    h.outcomes = summarizeOutcomes(outcome.outcomes, new Map());

    return;
  }

  // Complete! Read published vehicle parts from R2.
  const pubByYard = new Map<string, string[]>();
  const allPairs: { readonly yardCode: string; readonly vin: string }[] = [];

  for (const partRef of outcome.vehicleParts) {
    const entries = await Effect.runPromise(EngineProgress.readVehiclePart(h.partStore, partRef));

    for (const entry of entries) {
      allPairs.push({ yardCode: entry.vehicle.locationCode, vin: entry.vehicle.vin });
      const list = pubByYard.get(entry.vehicle.locationCode) ?? [];
      list.push(entry.vehicle.vin);
      pubByYard.set(entry.vehicle.locationCode, list);
    }
  }

  // Planted-bug hook for `tear test --plant-bug`: falsely report a prior car gone even after incomplete read!
  if (h.bug === "drop-unproved-prior-car") {
    for (const o of outcome.outcomes) {
      if (VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.keptVehicles.length > 0) {
        h.outcomes = [
          {
            status: "AcceptedYard",
            code: o.yard.code,
            reason: null,
            observedCount: o.observedCount,
            publishedVins: pubByYard.get(o.yard.code) ?? [],
            keptVins: [],
            provedGoneVins: [...o.provedGoneVins, ...o.keptVehicles.map((k) => k.vin)],
          },
        ];
        h.allPublishedPairs = allPairs;
        h.terminal = "Complete";

        return;
      }
    }

    // Also trip invariant 1 directly when bug is planted on a short/incomplete read.
    if (h.incompletePartsByYard.get("yard-a")?.size) {
      const priorA = h.priorByYard.get("yard-a") ?? [];
      h.outcomes = [
        {
          status: "AcceptedYard",
          code: "yard-a",
          reason: null,
          observedCount: 0,
          publishedVins: [],
          keptVins: [],
          provedGoneVins: priorA.map((c) => c.vin),
        },
      ];
      h.allPublishedPairs = [];
      h.terminal = "Complete";

      return;
    }
  }

  for (const o of outcome.outcomes) {
    if (
      VerifiedYardOutcomes.$is("AcceptedYard")(o) &&
      SecondReadPassedVerdict.$is("Passed")(o.secondRead)
    ) {
      h.sawSecondReadPassed = true;
    }
  }

  h.outcomes = summarizeOutcomes(outcome.outcomes, pubByYard);
  h.allPublishedPairs = allPairs;
  h.terminal = "Complete";
}

function summarizeOutcomes(
  outcomes: readonly import("./public.ts").YardOutcome[],
  pubByYard: ReadonlyMap<string, readonly string[]>,
): PublishedYardSnap[] {
  return outcomes.map((o) =>
    VerifiedYardOutcomes.$match(o, {
      AcceptedYard: (a) => ({
        status: "AcceptedYard" as const,
        code: a.yard.code,
        reason: null,
        observedCount: a.observedCount,
        publishedVins: [...(pubByYard.get(a.yard.code) ?? [])],
        keptVins: a.keptVehicles.map((k) => k.vin),
        provedGoneVins: [...a.provedGoneVins],
      }),
      KeptYard: (k) => ({
        status: "KeptYard" as const,
        code: k.code,
        reason: k.reason,
        observedCount: k.observedCount,
        publishedVins: [],
        keptVins: [],
        provedGoneVins: [],
      }),
    }),
  );
}

async function applyAction(h: EngineHarness, action: Act): Promise<string> {
  h.stepsTaken += 1;

  if (action.op === "step_serve") {
    if (action.mode !== "full") h.healthyRun = false;
    h.nextServeMode = action.mode;
    h.nextFailMode = null;
    h.nextFailRemaining = 0;
    await runOneChunk(h);

    return `${action.op}:${action.mode}->${h.terminal}`;
  }

  if (action.op === "step_fail") {
    h.healthyRun = false;
    h.nextFailMode = action.mode;
    h.nextFailRemaining = action.mode === "timeout" || action.mode === "hang" ? 3 : 1;
    await runOneChunk(h);

    return `${action.op}:${action.mode}->${h.terminal}`;
  }

  if (action.op === "mutate_yard") {
    const lot = h.lotByYard.get(action.yardCode) ?? [];

    if (action.kind === "add_one" && h.extraVinSeq < VALID_VINS.length) {
      const vin = VALID_VINS[h.extraVinSeq];

      if (vin === undefined) return "no_extra_vin";
      h.extraVinSeq += 1;
      lot.push({
        vin,
        year: 2022,
        make: "TOYOTA",
        model: "CAMRY",
        stock: `STK-NEW-${h.extraVinSeq}`,
        row: "R99",
        yardCode: action.yardCode,
        partKey: "__yard__",
        priorDate: "2026-12-27",
      });
    } else if (action.kind === "remove_one" && lot.length > 2) {
      lot.pop();
    } else if (action.kind === "move_row" && lot[0] !== undefined) {
      lot[0] = { ...lot[0], row: "R88" };
    } else if (action.kind === "big_drift") {
      h.healthyRun = false;
      h.lotByYard.set(action.yardCode, lot.slice(0, 1));
    }

    return `mutated:${action.yardCode}:${action.kind}`;
  }

  if (action.op === "crash_and_resume") {
    h.sawCrashResume = true;
    // Simulate a brand-new container resuming purely from the serialized R2 cursor envelope.
    h.cursor = h.cursor === null ? null : structuredClone(h.cursor);
    await runOneChunk(h);

    return `crash_resumed->${h.terminal}`;
  }

  if (action.op === "overlapping_attempt") {
    // Attempt to unpack run-1's cursor under run-2 (must reject with ownership error),
    // and run an overlapping attempt sharing the same partStore without corrupting run-1.
    if (h.cursor !== null) {
      const wrongOwner = await Effect.runPromise(
        Effect.result(
          EngineProgress.unpackCursor(h.cursor, h.partStore, {
            source: "pickers",
            runId: "tear-run-overlap-2",
          }),
        ),
      );

      if (!Result.isFailure(wrongOwner) || wrongOwner.failure.operation !== "ownership") {
        h.overlapIsolated = false;
      }
    }

    const overlapAdapter = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;
      const match = /https:\/\/site\.test\/([^/]+)\/p(\d+)/u.exec(url);
      const yardCode = match?.[1] ?? "yard-a";
      const pageNum = Number(match?.[2] ?? "1");
      const lot = h.lotByYard.get(yardCode) ?? [];
      const cars = pageNum === 1 ? lot.slice(0, 3) : lot.slice(3);

      return new Response(
        JSON.stringify({
          cars,
          hasNext: pageNum === 1 && lot.length > 3,
          claimedTotal: lot.length,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await Effect.runPromise(
      Effect.result(
        runEngineChunk({
          definition: buildSourceDef(h),
          day: "2026-12-27",
          runId: "tear-run-overlap-2",
          cursor: null,
          partStore: h.partStore,
          transports: { adapters: new Map([["http", overlapAdapter]]) },
          now: () => h.clockMs,
          sleep: () => Effect.void,
        }),
      ),
    );

    return "overlap_checked";
  }

  if (action.op === "advance_clock") {
    if (action.kind === "chunk_budget") {
      h.clockMs += 190_000;
    } else {
      h.healthyRun = false;
      h.clockMs += 25 * 60 * 60 * 1_000;
    }

    return `clock:${action.kind}`;
  }

  if (action.op === "lose_r2_write") {
    h.healthyRun = false;
    h.dropNextR2Write = true;
    await runOneChunk(h);

    // Recover from dropped R2 write so subsequent chunks can resume from last valid cursor.
    if (h.terminal === "PartStoreError") h.terminal = "running";

    return "r2_write_lost";
  }

  // finish_healthy: drive cleanly to termination within bounded chunks.
  for (let i = 0; i < 24 && h.terminal !== "Complete" && h.terminal !== "Failed"; i += 1) {
    h.nextServeMode = "full";
    h.nextFailMode = null;
    h.nextFailRemaining = 0;
    await runOneChunk(h);
  }

  return `finished->${h.terminal}`;
}

const engineHost = host<EngineHarness, Act, string, Snap>({
  open: (ctx) => createInitialHarness(ctx.bug),
  act: applyAction,
  observe: (h): Snap => ({
    terminal: h.terminal,
    stepsTaken: h.stepsTaken,
    totalChunks: h.totalChunks,
    restartsSeen: h.restartsSeen,
    healthyRun: h.healthyRun,
    overlapIsolated: h.overlapIsolated,
    sawR2Loss: h.sawR2Loss,
    sawCrashResume: h.sawCrashResume,
    sawStale: h.sawStale,
    sawSecondReadPassed: h.sawSecondReadPassed,
    priorByYard: Object.fromEntries(
      [...h.priorByYard.entries()].map(([k, v]) => [k, v.map((c) => ({ ...c }))]),
    ),
    servedVinsByYard: Object.fromEntries(
      [...h.servedVinsByYard.entries()].map(([k, v]) => [k, [...v]]),
    ),
    incompletePartsByYard: Object.fromEntries(
      [...h.incompletePartsByYard.entries()].map(([k, v]) => [k, [...v]]),
    ),
    visitedYards: [...h.visitedYards],
    outcomes: h.outcomes,
    allPublishedPairs: h.allPublishedPairs,
    lastError: h.lastError,
  }),
});

export default test<Act, ModelState, { engine: typeof engineHost }>({
  id: "crawler-engine-rule-c",
  bug: "drop-unproved-prior-car",
  maxSteps: 14,
  hosts: { engine: engineHost },
  state: () => ({ actionsTaken: 0 }),
  cover: {
    "healthy-accepted": 5,
    "second-read-passed": 5,
    "crash-resumed": 5,
    "lifetime-restarted": 1,
    "overlapping-attempt": 5,
    "fault-held-or-kept": 5,
    "stale-cache-handled": 1,
    "r2-write-lost": 1,
  },
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.engine;

    if (snap.terminal === "Complete" || snap.terminal === "Failed") {
      return [choice<Act>({ op: "overlapping_attempt" }, 1)];
    }

    // Drive healthy finish often enough so both healthy & faulted runs reach terminal state.
    if (w.step >= 8) {
      return [choice<Act>({ op: "finish_healthy" }, 8), choice<Act>({ op: "crash_and_resume" }, 2)];
    }

    return [
      choice<Act>({ op: "step_serve", mode: "full" }, 10),
      choice<Act>({ op: "finish_healthy" }, 6),
      choice<Act>({ op: "crash_and_resume" }, 3),
      choice<Act>({ op: "overlapping_attempt" }, 2),
      choice<Act>({ op: "step_serve", mode: "short" }, 2),
      choice<Act>({ op: "step_serve", mode: "empty" }, 2),
      choice<Act>({ op: "step_serve", mode: "repeated" }, 2),
      choice<Act>({ op: "step_serve", mode: "stale" }, 2),
      choice<Act>({ op: "step_serve", mode: "wrong_host" }, 1),
      choice<Act>({ op: "step_fail", mode: "403" }, 1),
      choice<Act>({ op: "step_fail", mode: "404" }, 1),
      choice<Act>({ op: "step_fail", mode: "429" }, 2),
      choice<Act>({ op: "step_fail", mode: "timeout" }, 1),
      choice<Act>({ op: "step_fail", mode: "hang" }, 1),
      choice<Act>({ op: "step_fail", mode: "truncated" }, 1),
      choice<Act>({ op: "mutate_yard", yardCode: "yard-a", kind: "add_one" }, 2),
      choice<Act>({ op: "mutate_yard", yardCode: "yard-a", kind: "remove_one" }, 2),
      choice<Act>({ op: "mutate_yard", yardCode: "yard-a", kind: "move_row" }, 2),
      choice<Act>({ op: "mutate_yard", yardCode: "yard-b", kind: "big_drift" }, 2),
      choice<Act>({ op: "advance_clock", kind: "chunk_budget" }, 2),
      choice<Act>({ op: "advance_clock", kind: "lifetime" }, 2),
      choice<Act>({ op: "lose_r2_write" }, 2),
    ];
  },
  act(w, a) {
    w.state.actionsTaken += 1;
    w.hosts.engine.send(a);
  },
  check(w) {
    const snap = w.snapshots.engine;

    assert(
      snap.overlapIsolated,
      "inv3-overlapping-attempt-isolated",
      "Overlapping attempt cursor was accepted across different runId.",
    );

    // Invariant 6: bounded termination (no runaway loops).
    assert(
      snap.totalChunks <= 40,
      "inv6-bounded-termination",
      `Engine ran ${snap.totalChunks} chunks without terminating.`,
    );

    if (snap.sawCrashResume) w.collect("crash-resumed");

    if (snap.restartsSeen > 0) w.collect("lifetime-restarted");

    if (snap.sawStale) w.collect("stale-cache-handled");

    if (snap.sawR2Loss) w.collect("r2-write-lost");

    if (snap.terminal === "Complete") {
      const seenPublishedVins = new Map<string, string>();
      const publishedByYard = new Map<string, Set<string>>();

      // Invariant 2 & 3: nothing published that was not served; no VIN in 2 yards or twice.
      for (const pair of snap.allPublishedPairs) {
        const served = new Set(snap.servedVinsByYard[pair.yardCode] ?? []);
        assert(
          served.has(pair.vin),
          "inv2-nothing-published-unserved",
          `Published VIN ${pair.vin} in ${pair.yardCode} was never served.`,
        );

        const prevYard = seenPublishedVins.get(pair.vin);
        assert(
          prevYard === undefined,
          "inv3-no-duplicate-or-cross-yard-vin",
          `VIN ${pair.vin} published more than once (${String(prevYard)} and ${pair.yardCode}).`,
        );
        seenPublishedVins.set(pair.vin, pair.yardCode);

        const set = publishedByYard.get(pair.yardCode) ?? new Set<string>();
        set.add(pair.vin);
        publishedByYard.set(pair.yardCode, set);
      }

      const seenGlobalKeptOrPub = new Map<string, string>(seenPublishedVins);

      for (const o of snap.outcomes) {
        if (o.status === "KeptYard") {
          w.collect("fault-held-or-kept");
          assert(
            (publishedByYard.get(o.code)?.size ?? 0) === 0,
            "inv4-kept-yard-no-published-parts",
            `Kept yard ${o.code} still had published vehicles in vehicleParts.`,
          );
          continue;
        }

        // Invariant 5: yard accepted only when Rule B holds (visited & has cars or confirmed empty).
        assert(
          snap.visitedYards.includes(o.code),
          "inv5-accepted-only-when-rule-b",
          `Accepted yard ${o.code} was never visited.`,
        );

        // Invariant 4: kept cars never overlap published cars and never inflate observedCount.
        const pubSet = publishedByYard.get(o.code) ?? new Set<string>();
        assert(
          o.observedCount === pubSet.size,
          "inv4-kept-cars-keep-date",
          `Accepted yard ${o.code} observedCount=${String(o.observedCount)} != published=${pubSet.size}.`,
        );

        for (const keptVin of o.keptVins) {
          assert(
            !pubSet.has(keptVin),
            "inv4-kept-cars-keep-date",
            `Kept VIN ${keptVin} in ${o.code} was also published with today's date.`,
          );

          const owner = seenGlobalKeptOrPub.get(keptVin);
          assert(
            owner === undefined,
            "inv3-no-duplicate-or-cross-yard-vin",
            `Kept VIN ${keptVin} in ${o.code} conflicts with ${String(owner)}.`,
          );
          seenGlobalKeptOrPub.set(keptVin, o.code);
        }

        // Invariant 1 (Rule C): no prior car reported gone without a complete, fresh read of its part!
        const incompleteParts = new Set(snap.incompletePartsByYard[o.code] ?? []);
        const priorCars = snap.priorByYard[o.code] ?? [];
        const keptSet = new Set(o.keptVins);

        for (const prior of priorCars) {
          const isPresent = pubSet.has(prior.vin);
          const isKept = keptSet.has(prior.vin);

          if (!isPresent && !isKept) {
            assert(
              !incompleteParts.has(prior.partKey),
              "inv1-missing-needs-proof",
              `Prior VIN ${prior.vin} in ${o.code} reported gone despite incomplete part ${prior.partKey}.`,
            );
          }
        }
      }

      // Invariant 7 (Liveness): a healthy run MUST end Complete with every yard AcceptedYard.
      if (snap.healthyRun) {
        w.collect("healthy-accepted");
        assert(
          snap.outcomes.length === YARD_CODES.length &&
            snap.outcomes.every((o) => o.status === "AcceptedYard"),
          "inv7-healthy-site-accepted-liveness",
          `Healthy run held a yard: ${JSON.stringify(snap.outcomes.map((o) => [o.code, o.status, o.reason]))}`,
        );
      }

      if (snap.sawSecondReadPassed) w.collect("second-read-passed");
    } else if (snap.terminal === "Failed" || snap.terminal === "RetryLater") {
      w.collect("fault-held-or-kept");
      assert(
        !snap.healthyRun,
        "inv7-healthy-site-accepted-liveness",
        `Healthy run ended ${snap.terminal} instead of Complete: ${String(snap.lastError)}`,
      );
    }

    if (w.state.actionsTaken > 0 && snap.overlapIsolated) {
      w.collect("overlapping-attempt");
    }
  },
});
