import { gzipSync } from "node:zlib";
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
  AuthoritativeRosterJoin,
  PageBody,
  SecondReadPassedVerdict,
  VehicleResult,
  documentedOverride,
  rosterEnrichmentAgreed,
  type CensusVehicle,
  type PageRequest,
  type PaginationStructure,
  type ReadOutcome,
  type SourceDefinition,
  type YardDefinition,
  type YardOutcome,
} from "./public.ts";
import { recordedRunFromBundles } from "./replay.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import {
  createHttpTransportAdapter,
  TransportFailure,
  type TransportAdapter,
} from "./transport.ts";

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
  readonly priorCarListMissing: boolean;
}

interface Snap {
  readonly terminal: "running" | "Complete" | "Failed" | "RetryLater" | "Defer" | "PartStoreError";
  readonly stepsTaken: number;
  readonly totalChunks: number;
  readonly restartsSeen: number;
  readonly healthyRun: boolean;
  readonly overlapIsolated: boolean;
  readonly sawOverlapAttempt: boolean;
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
  sawOverlapAttempt: boolean;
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
    sawOverlapAttempt: false,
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
            priorCarListMissing: false,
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
          priorCarListMissing: false,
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
        priorCarListMissing: a.priorCarListMissing,
      }),
      KeptYard: (k) => ({
        status: "KeptYard" as const,
        code: k.code,
        reason: k.reason,
        observedCount: k.observedCount,
        publishedVins: [],
        keptVins: [],
        provedGoneVins: [],
        priorCarListMissing: false,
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
      if (h.terminal === "running") h.sawOverlapAttempt = true;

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
    sawOverlapAttempt: h.sawOverlapAttempt,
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

    if (snap.sawOverlapAttempt && snap.overlapIsolated) {
      w.collect("overlapping-attempt");
    }
  },
});

// ============================================================================
// Model 2: Slices, Bookends, Totals, Cross-Yard, Raw VIN, Closing 404, Budget
// ============================================================================

type IntegrityScenario =
  | "healthy_sliced"
  | "slice_unreadable_overlap"
  | "slice_short_readable"
  | "slice_unreadable_over_30pct"
  | "slice_unreadable_shortfall"
  | "fail_unsliced_page"
  | "wrong_location_code"
  | "unvisited_yard"
  | "swap_all_on_closing"
  | "closing_add_remove"
  | "bad_yard_claimed_total"
  | "transient_429_then_ok"
  | "bookends_move_row"
  | "cross_yard_vin"
  | "persistent_cached_empty"
  | "closing_page_404"
  | "messy_vin"
  | "wall_budget_once"
  | "wall_budget_hang_forever";

type IntegrityAct = { readonly scenario: IntegrityScenario };

interface IntegritySnap {
  readonly scenario: IntegrityScenario | null;
  readonly terminal: "idle" | "Complete" | "Failed" | "RetryLater" | "Defer";
  readonly chunks: number;
  readonly outcomes: readonly PublishedYardSnap[];
  readonly publishedRowsByVin: Readonly<Record<string, string | null>>;
  readonly allPublishedPairs: readonly { readonly yardCode: string; readonly vin: string }[];
  readonly rejectedCount: number;
  readonly expectedClosingVins: readonly string[];
}

interface IntegrityHarness {
  last: IntegritySnap;
}

function makeModel2Vin(n: number): string {
  return `1HGCM82633A${String(n).padStart(6, "0")}`;
}

function makeModel2Car(
  n: number,
  yardCode: string,
  make: string,
  model: string,
  row = `R${n}`,
): PlainCar {
  return {
    vin: makeModel2Vin(n),
    year: 2019,
    make,
    model,
    stock: `S-${n}`,
    row,
    yardCode,
    partKey: make.toLowerCase(),
    priorDate: "2026-12-20",
  };
}

async function runIntegrityScenario(scenario: IntegrityScenario): Promise<IntegritySnap> {
  const yardA = makeYardDef("yard-a");
  const yardB = makeYardDef("yard-b");
  const yardGhost = makeYardDef("yard-ghost");

  // 10 prior cars in yard-a: 5 HONDA (1..5), 3 FORD (6..8), 2 TOYOTA (9..10)
  const priorA: PlainCar[] = [
    ...Array.from({ length: 5 }, (_, i) => makeModel2Car(i + 1, "yard-a", "HONDA", "CIVIC")),
    ...Array.from({ length: 3 }, (_, i) => makeModel2Car(i + 6, "yard-a", "FORD", "FOCUS")),
    ...Array.from({ length: 2 }, (_, i) => makeModel2Car(i + 9, "yard-a", "TOYOTA", "CAMRY")),
  ];

  const priorB: PlainCar[] = Array.from({ length: 4 }, (_, i) =>
    makeModel2Car(21 + i, "yard-b", "HONDA", "ACCORD"),
  );

  const yards: YardDefinition[] =
    scenario === "unvisited_yard"
      ? [yardA, yardGhost]
      : scenario === "cross_yard_vin" || scenario === "wrong_location_code"
        ? [yardA, yardB]
        : [yardA];

  const pagination: PaginationStructure =
    scenario === "bookends_move_row"
      ? { kind: "paged-list", closingScope: "bookends" }
      : scenario === "swap_all_on_closing" ||
          scenario === "closing_add_remove" ||
          scenario === "closing_page_404"
        ? { kind: "paged-list", closingScope: "full-yard" }
        : { kind: "none", reason: "Single-pass integrity model." };

  const expectedClosingVins =
    scenario === "closing_add_remove"
      ? [...priorA.slice(0, 9).map((c) => c.vin), makeModel2Vin(99)]
      : priorA.map((c) => c.vin);

  let budgetHits = 0;
  let rateLimitFired = false;

  const def: SourceDefinition<
    {
      readonly car: PlainCar;
      readonly forceLocation?: string | undefined;
      readonly rawVin?: string | undefined;
    },
    undefined
  > = {
    source: "pickers",
    yards: { kind: "static", yards },
    site: {
      baseUrl: "https://m2.test",
      platform: "tear-m2",
      transport: "http",
      limits: {
        spacingMs: documentedOverride(0, "Virtual clock model test."),
      },
    },
    pagination,
    start: () => {
      let toyotaAdvertised = 2;

      if (scenario === "slice_unreadable_shortfall") toyotaAdvertised = 3;
      else if (scenario === "slice_short_readable") toyotaAdvertised = 8;

      if (
        scenario === "healthy_sliced" ||
        scenario === "slice_unreadable_overlap" ||
        scenario === "slice_short_readable" ||
        scenario === "slice_unreadable_over_30pct" ||
        scenario === "slice_unreadable_shortfall"
      ) {
        return {
          pages: [
            {
              key: "s-honda",
              kind: "listing",
              url: "https://m2.test/a/honda",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: { key: "honda", make: "HONDA", model: "CIVIC", advertisedCount: 5 },
            },
            {
              key: "s-ford",
              kind: "listing",
              url: "https://m2.test/a/ford",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: { key: "ford", make: "FORD", model: "FOCUS", advertisedCount: 3 },
            },
            {
              key: "s-toyota",
              kind: "listing",
              url: "https://m2.test/a/toyota",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: {
                key: "toyota",
                make: "TOYOTA",
                model: "CAMRY",
                advertisedCount: toyotaAdvertised,
              },
            },
          ],
          initialState: undefined,
        };
      }

      if (scenario === "bookends_move_row") {
        return {
          pages: [
            {
              key: "p1",
              kind: "listing",
              url: "https://m2.test/a/p1",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
            {
              key: "p2",
              kind: "listing",
              url: "https://m2.test/a/p2",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
            {
              key: "p3",
              kind: "listing",
              url: "https://m2.test/a/p3",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
          ],
          initialState: undefined,
        };
      }

      if (scenario === "closing_page_404") {
        return {
          pages: [
            {
              key: "p1",
              kind: "listing",
              url: "https://m2.test/a/p1",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
            {
              key: "p2",
              kind: "listing",
              url: "https://m2.test/a/p2",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
          ],
          initialState: undefined,
        };
      }

      if (scenario === "cross_yard_vin" || scenario === "wrong_location_code") {
        return {
          pages: [
            {
              key: "a-1",
              kind: "listing",
              url: "https://m2.test/a/all",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
            {
              key: "b-1",
              kind: "listing",
              url: "https://m2.test/b/all",
              expectedMime: "application/json",
              yardCode: "yard-b",
            },
          ],
          initialState: undefined,
        };
      }

      return {
        pages: [
          {
            key: "a-all",
            kind: "listing",
            url: "https://m2.test/a/all",
            expectedMime: "application/json",
            yardCode: "yard-a",
          },
        ],
        initialState: undefined,
      };
    },
    read: (
      page,
      _body,
      ctx,
    ): ReadOutcome<
      {
        readonly car: PlainCar;
        readonly forceLocation?: string | undefined;
        readonly rawVin?: string | undefined;
      },
      undefined
    > => {
      if (scenario === "persistent_cached_empty") {
        return { cars: [], empty: { kind: "confirmed-empty" } };
      }

      if (page.slice !== undefined) {
        const key = page.slice.key;

        if (key === "honda") {
          if (scenario === "slice_unreadable_over_30pct") {
            return {
              unreadable: {
                yardCode: "yard-a",
                sliceKey: "honda",
                make: "HONDA",
                model: "CIVIC",
                reason: "50% slice unreadable",
                advertisedCount: 5,
              },
            };
          }

          return {
            cars: priorA.slice(0, 5).map((car) => ({
              yardCode: "yard-a",
              identityKey: car.vin,
              row: { car },
            })),
          };
        }

        if (key === "ford") {
          const extraToyota = scenario === "slice_unreadable_overlap" ? priorA.slice(8, 9) : [];

          return {
            cars: [...priorA.slice(5, 8), ...extraToyota].map((car) => ({
              yardCode: "yard-a",
              identityKey: car.vin,
              row: { car },
            })),
          };
        }

        if (scenario === "slice_unreadable_overlap" || scenario === "slice_unreadable_shortfall") {
          return {
            unreadable: {
              yardCode: "yard-a",
              sliceKey: "toyota",
              make: "TOYOTA",
              model: "CAMRY",
              reason: "Toyota slice unreadable",
              advertisedCount: scenario === "slice_unreadable_shortfall" ? 3 : 2,
            },
          };
        }

        const toyotaCars = priorA.slice(8, 10).map((car) => ({
          yardCode: "yard-a",
          identityKey: car.vin,
          row: { car },
        }));

        if (scenario === "slice_short_readable") {
          return { cars: toyotaCars, claimedTotal: { scope: "slice", count: 8 } };
        }

        return { cars: toyotaCars };
      }

      if (scenario === "bookends_move_row") {
        if (page.key.endsWith("p1")) {
          const first = priorA[0];

          return {
            cars: priorA.slice(0, 4).map((car) => ({
              yardCode: "yard-a",
              identityKey: car.vin,
              row: {
                car:
                  ctx.isSecondRead && first !== undefined && car.vin === first.vin
                    ? { ...car, row: "R-CLOSING" }
                    : car,
              },
            })),
          };
        }

        if (page.key.endsWith("p2")) {
          return {
            cars: priorA.slice(4, 7).map((car) => ({
              yardCode: "yard-a",
              identityKey: car.vin,
              row: { car },
            })),
          };
        }

        return {
          cars: priorA.slice(7, 10).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
        };
      }

      if (scenario === "closing_page_404") {
        const subset = page.key.endsWith("p1") ? priorA.slice(0, 8) : priorA.slice(8, 10);

        return {
          cars: subset.map((car) => ({ yardCode: "yard-a", identityKey: car.vin, row: { car } })),
        };
      }

      if (page.yardCode === "yard-b") {
        const extraCross = scenario === "cross_yard_vin" ? priorA.slice(0, 1) : [];

        return {
          cars: [...priorB, ...extraCross.map((c) => ({ ...c, yardCode: "yard-b" }))].map(
            (car) => ({
              yardCode: "yard-b",
              identityKey: car.vin,
              row: { car },
            }),
          ),
        };
      }

      if (scenario === "swap_all_on_closing" && ctx.isSecondRead) {
        const swapped = Array.from({ length: 10 }, (_, i) =>
          makeModel2Car(50 + i, "yard-a", "HONDA", "CIVIC"),
        );

        return {
          cars: swapped.map((car) => ({ yardCode: "yard-a", identityKey: car.vin, row: { car } })),
        };
      }

      if (scenario === "closing_add_remove" && ctx.isSecondRead) {
        const added = makeModel2Car(99, "yard-a", "TOYOTA", "COROLLA", "R99");

        return {
          cars: [...priorA.slice(0, 9), added].map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
        };
      }

      return {
        cars: priorA.map((car, idx) => ({
          yardCode: "yard-a",
          identityKey: car.vin,
          row: {
            car,
            forceLocation: scenario === "wrong_location_code" && idx === 0 ? "yard-b" : undefined,
            rawVin:
              scenario === "messy_vin" && idx === 0 ? `  ${car.vin.toLowerCase()}  ` : undefined,
          },
        })),
        claimedTotal:
          scenario === "bad_yard_claimed_total" ? { scope: "yard", count: 40 } : undefined,
      };
    },
    toVehicle: (row, yard) => {
      const base = toCensus(row.car, yard);

      return VehicleResult.accepted({
        ...base,
        locationCode: row.forceLocation ?? yard.code,
        vin: row.rawVin ?? base.vin,
      });
    },
  };

  const adapter: TransportAdapter = {
    kind: "http",
    name: "m2-adapter",
    send: (req) => {
      if (scenario === "wall_budget_hang_forever") {
        return Effect.fail(
          TransportFailure.ChunkWallBudgetExceeded({
            elapsedMs: 185_000,
            budgetMs: 180_000,
            url: req.url,
            detail: "Simulated perpetual wall budget hit.",
          }),
        );
      }

      if (scenario === "wall_budget_once" && budgetHits === 0) {
        budgetHits += 1;

        return Effect.fail(
          TransportFailure.ChunkWallBudgetExceeded({
            elapsedMs: 185_000,
            budgetMs: 180_000,
            url: req.url,
            detail: "Simulated single wall budget pause.",
          }),
        );
      }

      if (scenario === "fail_unsliced_page") {
        return Effect.succeed({
          status: 403,
          finalUrl: req.url,
          headers: {},
          body: "blocked",
          bytes: 7,
        });
      }

      if (scenario === "transient_429_then_ok" && !rateLimitFired) {
        rateLimitFired = true;

        return Effect.succeed({
          status: 429,
          finalUrl: req.url,
          headers: { "retry-after": "120" },
          body: "rate limited",
          bytes: 12,
        });
      }

      if (scenario === "persistent_cached_empty") {
        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: {
            "content-type": "application/json",
            "cf-cache-status": "HIT",
            age: "600",
          },
          body: "{}",
          bytes: 2,
        });
      }

      if (scenario === "closing_page_404" && req.url.endsWith("/p2") && budgetHits > 0) {
        return Effect.succeed({
          status: 404,
          finalUrl: req.url,
          headers: {},
          body: "not found",
          bytes: 9,
        });
      }

      if (scenario === "closing_page_404" && req.url.endsWith("/p2")) {
        budgetHits += 1;
      }

      return Effect.succeed({
        status: 200,
        finalUrl: req.url,
        headers: { "content-type": "application/json" },
        body: "{}",
        bytes: 2,
      });
    },
  };

  const partStore = createInMemoryPartStore();
  let cursor: EngineCursorEnvelope | null = null;
  let clockMs = BASE_TIME_MS;
  let chunks = 0;
  let terminal: IntegritySnap["terminal"] = "Failed";
  let rawOutcomes: readonly YardOutcome[] = [];
  const pubByYard = new Map<string, string[]>();
  const allPairs: { readonly yardCode: string; readonly vin: string }[] = [];
  const publishedRowsByVin: Record<string, string | null> = {};
  let rejectedCount = 0;

  const priorCounts = new Map<string, number>([
    ["yard-a", priorA.length],
    ...(yards.some((y) => y.code === "yard-b") ? ([["yard-b", priorB.length]] as const) : []),
    ...(yards.some((y) => y.code === "yard-ghost") ? ([["yard-ghost", 5]] as const) : []),
  ]);

  const priorVehicles = new Map<string, readonly CensusVehicle[]>([
    ["yard-a", priorA.map((c) => toCensus(c, yardA))],
    ...(yards.some((y) => y.code === "yard-b")
      ? ([["yard-b", priorB.map((c) => toCensus(c, yardB))]] as const)
      : []),
  ]);

  for (let i = 0; i < 12; i += 1) {
    const out: ChunkRunOutcome = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: `m2-${scenario}`,
        cursor: cursor === null ? null : structuredClone(cursor),
        partStore,
        transports: { adapters: new Map([["http", adapter]]) },
        priorState: { priorCountsByYard: priorCounts, priorVehiclesByYard: priorVehicles },
        now: () => clockMs,
        sleep: (ms) =>
          Effect.sync(() => {
            clockMs += ms;
          }),
      }),
    );

    chunks += 1;

    if (ChunkRunOutcome.$is("Continue")(out)) {
      cursor = out.cursor;
      continue;
    }

    if (ChunkRunOutcome.$is("Defer")(out)) {
      cursor = out.cursor;
      clockMs += out.deferMs;
      continue;
    }

    if (ChunkRunOutcome.$is("RetryLater")(out)) {
      terminal = "RetryLater";
      rawOutcomes = out.outcomes;
      break;
    }

    if (ChunkRunOutcome.$is("Failed")(out)) {
      terminal = "Failed";
      rawOutcomes = out.outcomes;
      break;
    }

    terminal = "Complete";
    rawOutcomes = out.outcomes;
    rejectedCount = out.counts.rejected;

    for (const partRef of out.vehicleParts) {
      const entries = await Effect.runPromise(EngineProgress.readVehiclePart(partStore, partRef));

      for (const e of entries) {
        allPairs.push({ yardCode: e.vehicle.locationCode, vin: e.vehicle.vin });
        publishedRowsByVin[e.vehicle.vin] = e.vehicle.row;
        const list = pubByYard.get(e.vehicle.locationCode) ?? [];
        list.push(e.vehicle.vin);
        pubByYard.set(e.vehicle.locationCode, list);
      }
    }

    break;
  }

  return {
    scenario,
    terminal,
    chunks,
    outcomes: summarizeOutcomes(rawOutcomes, pubByYard),
    publishedRowsByVin,
    allPublishedPairs: allPairs,
    rejectedCount,
    expectedClosingVins,
  };
}

const integrityHost = host<IntegrityHarness, IntegrityAct, string, IntegritySnap>({
  open: () => ({
    last: {
      scenario: null,
      terminal: "idle",
      chunks: 0,
      outcomes: [],
      publishedRowsByVin: {},
      allPublishedPairs: [],
      rejectedCount: 0,
      expectedClosingVins: [],
    },
  }),
  act: async (h, a) => {
    h.last = await runIntegrityScenario(a.scenario);

    return `${a.scenario}->${h.last.terminal}`;
  },
  observe: (h) => h.last,
});

const INTEGRITY_SCENARIOS: readonly IntegrityScenario[] = [
  "healthy_sliced",
  "slice_unreadable_overlap",
  "slice_short_readable",
  "slice_unreadable_over_30pct",
  "slice_unreadable_shortfall",
  "fail_unsliced_page",
  "wrong_location_code",
  "unvisited_yard",
  "swap_all_on_closing",
  "closing_add_remove",
  "bad_yard_claimed_total",
  "transient_429_then_ok",
  "bookends_move_row",
  "cross_yard_vin",
  "persistent_cached_empty",
  "closing_page_404",
  "messy_vin",
  "wall_budget_once",
  "wall_budget_hang_forever",
];

export const publishKeptGoneIntegrity = test<
  IntegrityAct,
  Record<string, never>,
  { integrity: typeof integrityHost }
>({
  id: "crawler-engine-publish-kept-gone",
  maxSteps: 6,
  hosts: { integrity: integrityHost },
  state: () => ({}),
  cover: {
    "slice-overlap-disjoint": 1,
    "slice-short-held": 1,
    "over-30pct-held": 1,
    "shortfall-held": 1,
    "closing-list-updated": 1,
    "bookends-closing-field": 1,
    "closing-404-carried": 1,
    "wall-budget-recovered": 1,
  },
  choices: () => INTEGRITY_SCENARIOS.map((scenario) => choice<IntegrityAct>({ scenario }, 1)),
  act(w, a) {
    w.hosts.integrity.send(a);
  },
  check(w) {
    const s = w.snapshots.integrity;

    if (s.scenario === null) return;

    const yardA = s.outcomes.find((o) => o.code === "yard-a");

    // Invariant 3 & canonical VIN format across ALL scenarios
    const seenVins = new Set<string>();

    for (const pair of s.allPublishedPairs) {
      assert(
        /^[A-HJ-NPR-Z0-9]{17}$/u.test(pair.vin),
        "m2-canonical-vin-format",
        `Non-canonical VIN published: "${pair.vin}".`,
      );
      assert(
        !seenVins.has(pair.vin),
        "m2-no-duplicate-or-cross-yard-vin",
        `VIN ${pair.vin} published twice or across two yards.`,
      );
      seenVins.add(pair.vin);
    }

    // Invariant 4: kept and published never overlap
    for (const o of s.outcomes) {
      if (o.status !== "AcceptedYard") continue;
      const pub = new Set(o.publishedVins);

      for (const k of o.keptVins) {
        assert(
          !pub.has(k),
          "m2-kept-never-published",
          `VIN ${k} was both published and kept in ${o.code}.`,
        );
      }
    }

    switch (s.scenario) {
      case "healthy_sliced":
      case "transient_429_then_ok":
      case "messy_vin":
      case "wall_budget_once":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 10,
          `m2-${s.scenario}-complete`,
          `Expected Complete with 10 published cars for ${s.scenario}, got ${s.terminal}/${String(yardA?.status)}/${String(yardA?.publishedVins.length)}.`,
        );

        if (s.scenario === "wall_budget_once") w.collect("wall-budget-recovered");
        break;

      case "slice_unreadable_overlap":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 9 &&
            yardA.keptVins.length === 1,
          "m2-slice-overlap-disjoint",
          `Expected 9 published + 1 disjoint kept car, got pub=${String(yardA?.publishedVins.length)} kept=${String(yardA?.keptVins.length)}.`,
        );
        w.collect("slice-overlap-disjoint");
        break;

      case "slice_short_readable":
      case "slice_unreadable_over_30pct":
      case "slice_unreadable_shortfall":
      case "fail_unsliced_page":
      case "swap_all_on_closing":
      case "bad_yard_claimed_total":
      case "cross_yard_vin":
      case "persistent_cached_empty":
        assert(
          s.terminal !== "Complete" && yardA?.status !== "AcceptedYard",
          `m2-${s.scenario}-must-hold`,
          `Scenario ${s.scenario} must hold yard-a, got ${s.terminal}/${String(yardA?.status)}.`,
        );

        if (s.scenario === "slice_short_readable") w.collect("slice-short-held");

        if (s.scenario === "slice_unreadable_over_30pct") w.collect("over-30pct-held");

        if (s.scenario === "slice_unreadable_shortfall") w.collect("shortfall-held");
        break;

      case "wrong_location_code": {
        const yardB = s.outcomes.find((o) => o.code === "yard-b");
        assert(
          s.terminal === "Complete" &&
            s.rejectedCount === 1 &&
            yardB?.status === "AcceptedYard" &&
            yardB.publishedVins.length === 4 &&
            !yardB.publishedVins.includes(makeModel2Vin(1)),
          "m2-wrong-location-code-rejected",
          `Wrong locationCode car leaked into yard-b or was not rejected (rej=${s.rejectedCount}, yardB=${String(yardB?.publishedVins.length)}).`,
        );
        break;
      }

      case "unvisited_yard": {
        const ghost = s.outcomes.find((o) => o.code === "yard-ghost");
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            ghost?.status === "KeptYard",
          "m2-unvisited-yard-held",
          `Unvisited yard-ghost was ${String(ghost?.status)} instead of KeptYard.`,
        );
        break;
      }

      case "closing_add_remove": {
        const expected = [...s.expectedClosingVins].sort();
        const actual = [...(yardA?.publishedVins ?? [])].sort();
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            JSON.stringify(actual) === JSON.stringify(expected),
          "m2-closing-list-published",
          `Closing add/remove published wrong list: got ${actual.length} cars.`,
        );
        w.collect("closing-list-updated");
        break;
      }

      case "bookends_move_row":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            s.publishedRowsByVin[makeModel2Vin(1)] === "R-CLOSING",
          "m2-bookends-closing-field",
          `Bookends published opening row ${String(s.publishedRowsByVin[makeModel2Vin(1)])} instead of R-CLOSING.`,
        );
        w.collect("bookends-closing-field");
        break;

      case "closing_page_404":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 10,
          "m2-closing-404-carries-opening",
          `Closing 404 dropped opening cars: got ${String(yardA?.publishedVins.length)}/10.`,
        );
        w.collect("closing-404-carried");
        break;

      case "wall_budget_hang_forever":
        assert(
          (s.terminal === "Failed" || s.terminal === "RetryLater") && s.chunks === 3,
          "m2-wall-budget-bounded-termination",
          `Hanging wall-budget page failed to terminate at attempt cap 3 (terminal=${s.terminal}, chunks=${s.chunks}).`,
        );
        break;
    }
  },
});

// ============================================================================
// Model 3: Asymmetric Authoritative-Roster Join & Discovered Directory Lifecycle
// ============================================================================

type JoinDiscoveryScenario =
  | "roster_only_ymm_match"
  | "roster_only_ymm_mismatch"
  | "blank_stock_conflict"
  | "stale_directory_retry"
  | "permanent_403_bounded"
  | "discovered_zero_yards";

type JoinDiscoveryAct = { readonly scenario: JoinDiscoveryScenario };

interface JoinDiscoverySnap {
  readonly scenario: JoinDiscoveryScenario | null;
  readonly terminal: "idle" | "Complete" | "Failed" | "RetryLater";
  readonly chunks: number;
  readonly retryLaterExpiries: readonly number[];
  readonly outcomes: readonly PublishedYardSnap[];
  readonly confirmedFromPriorRoster: number;
  readonly waitingForVinCount: number;
}

interface JoinDiscoveryHarness {
  last: JoinDiscoverySnap;
}

async function runJoinDiscoveryScenario(
  scenario: JoinDiscoveryScenario,
): Promise<JoinDiscoverySnap> {
  const yardA = makeYardDef("yard-a");

  const priorA = Array.from({ length: 10 }, (_, i) =>
    makeModel2Car(101 + i, "yard-a", "HONDA", "CIVIC"),
  );

  const isDiscovered = scenario === "stale_directory_retry" || scenario === "discovered_zero_yards";
  let dirCalls = 0;

  const def: SourceDefinition<{ readonly vin: string; readonly stock: string }, undefined> = {
    source: "pickers",
    yards: isDiscovered ? { kind: "discovered" } : { kind: "static", yards: [yardA] },
    site: {
      baseUrl: "https://m3.test",
      platform: "tear-m3",
      transport: "http",
      limits: { spacingMs: documentedOverride(0, "Virtual clock model test.") },
    },
    pagination: { kind: "none", reason: "Roster join & directory model." },
    start: () => ({
      pages: [
        isDiscovered
          ? {
              key: "dir",
              kind: "directory",
              url: "https://m3.test/dir",
              expectedMime: "application/json",
            }
          : {
              key: "a",
              kind: "listing",
              url: "https://m3.test/a",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
      ],
      initialState: undefined,
    }),
    read: (page) => {
      if (page.kind === "directory") {
        if (scenario === "discovered_zero_yards") return { discoveredYards: [] };

        return {
          discoveredYards: [yardA],
          next: [
            {
              key: "a",
              kind: "listing",
              url: "https://m3.test/a",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
          ],
        };
      }

      if (scenario === "stale_directory_retry" || scenario === "permanent_403_bounded") {
        return {
          cars: priorA.map((c) => ({
            yardCode: "yard-a",
            identityKey: c.vin,
            row: { vin: c.vin, stock: c.stock },
          })),
        };
      }

      if (scenario === "blank_stock_conflict") {
        const dupStock = priorA[0]?.stock ?? "S101";

        const roster = priorA.map((c) => ({
          stockNumber: c.stock,
          year: c.year,
          make: c.make,
          model: c.model,
          row: { stock: c.stock },
        }));

        const enrich = [
          ...priorA.slice(1).map((c) => ({
            stockNumber: c.stock,
            vin: c.vin,
            year: c.year,
            make: c.make,
            model: c.model,
            enrichment: { vin: c.vin },
          })),
          {
            stockNumber: dupStock,
            vin: makeModel2Vin(900),
            year: 2024,
            make: "FORD",
            model: "F150",
            enrichment: { vin: makeModel2Vin(900) },
          },
          {
            stockNumber: dupStock,
            vin: makeModel2Vin(901),
            year: 2024,
            make: "FORD",
            model: "F150",
            enrichment: { vin: makeModel2Vin(901) },
          },
        ];

        const joined = AuthoritativeRosterJoin.join({
          yardCode: "yard-a",
          authoritativeRoster: roster,
          enrichmentList: enrich,
          merge: (r, e) => rosterEnrichmentAgreed({ vin: e.vin, stock: r.stock }),
        });

        return { cars: joined.agreed, enrichmentDiscrepancies: joined.discrepancies };
      }

      // roster_only_ymm_match vs roster_only_ymm_mismatch on stock of priorA[0]
      const target = priorA[0];

      const roster = priorA.map((c, i) => ({
        stockNumber: c.stock,
        year: i === 0 && scenario === "roster_only_ymm_mismatch" ? 2023 : c.year,
        make: i === 0 && scenario === "roster_only_ymm_mismatch" ? "FORD" : c.make,
        model: i === 0 && scenario === "roster_only_ymm_mismatch" ? "F150" : c.model,
        row: { stock: c.stock },
      }));

      const enrich = priorA
        .filter((c) => target === undefined || c.stock !== target.stock)
        .map((c) => ({
          stockNumber: c.stock,
          vin: c.vin,
          year: c.year,
          make: c.make,
          model: c.model,
          enrichment: { vin: c.vin },
        }));

      const joined = AuthoritativeRosterJoin.join({
        yardCode: "yard-a",
        authoritativeRoster: roster,
        enrichmentList: enrich,
        merge: (r, e) => rosterEnrichmentAgreed({ vin: e.vin, stock: r.stock }),
      });

      return { cars: joined.agreed, enrichmentDiscrepancies: joined.discrepancies };
    },
    toVehicle: (row, yard) => {
      const priorMatch = priorA.find((c) => c.vin === row.vin);
      const base = toCensus(priorMatch ?? makeModel2Car(999, yard.code, "FORD", "F150"), yard);

      return VehicleResult.accepted({ ...base, vin: row.vin, stockNumber: row.stock });
    },
  };

  const adapter: TransportAdapter = {
    kind: "http",
    name: "m3-adapter",
    send: (req) => {
      if (scenario === "permanent_403_bounded") {
        return Effect.succeed({
          status: 403,
          finalUrl: req.url,
          headers: {},
          body: "forbidden",
          bytes: 9,
        });
      }

      if (scenario === "stale_directory_retry" && req.url.endsWith("/dir")) {
        dirCalls += 1;
        const stale = dirCalls <= 2;

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: stale
            ? { "content-type": "application/json", "cf-cache-status": "STALE", age: "900" }
            : { "content-type": "application/json", "cf-cache-status": "MISS", age: "0" },
          body: "{}",
          bytes: 2,
        });
      }

      return Effect.succeed({
        status: 200,
        finalUrl: req.url,
        headers: { "content-type": "application/json" },
        body: "{}",
        bytes: 2,
      });
    },
  };

  const partStore = createInMemoryPartStore();
  let cursor: EngineCursorEnvelope | null = null;
  let clockMs = BASE_TIME_MS;
  let chunks = 0;
  let terminal: JoinDiscoverySnap["terminal"] = "Failed";
  const retryLaterExpiries: number[] = [];
  let rawOutcomes: readonly YardOutcome[] = [];
  const pubByYard = new Map<string, string[]>();
  let confirmedFromPriorRoster = 0;
  let waitingForVinCount = 0;

  for (let i = 0; i < 8; i += 1) {
    const out: ChunkRunOutcome = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: `m3-${scenario}`,
        cursor: cursor === null ? null : structuredClone(cursor),
        partStore,
        transports: { adapters: new Map([["http", adapter]]) },
        priorState:
          scenario === "discovered_zero_yards"
            ? undefined
            : {
                priorCountsByYard: new Map([["yard-a", priorA.length]]),
                priorVehiclesByYard: new Map([["yard-a", priorA.map((c) => toCensus(c, yardA))]]),
              },
        now: () => clockMs,
        sleep: (ms) =>
          Effect.sync(() => {
            clockMs += ms;
          }),
      }),
    );

    chunks += 1;

    if (ChunkRunOutcome.$is("Continue")(out)) {
      cursor = out.cursor;
      continue;
    }

    if (ChunkRunOutcome.$is("RetryLater")(out)) {
      retryLaterExpiries.push(out.cursor.lifetime.lifetimeExpiresAt);
      cursor = out.cursor;
      clockMs += out.retryAfterMs;
      terminal = "RetryLater";
      rawOutcomes = out.outcomes;
      continue;
    }

    if (ChunkRunOutcome.$is("Failed")(out)) {
      terminal = "Failed";
      rawOutcomes = out.outcomes;
      break;
    }

    if (ChunkRunOutcome.$is("Complete")(out)) {
      terminal = "Complete";
      rawOutcomes = out.outcomes;
      confirmedFromPriorRoster = out.diagnostics.confirmedFromPriorRoster;
      waitingForVinCount = out.diagnostics.waitingForVinCount;

      for (const partRef of out.vehicleParts) {
        const entries = await Effect.runPromise(EngineProgress.readVehiclePart(partStore, partRef));

        for (const e of entries) {
          const list = pubByYard.get(e.vehicle.locationCode) ?? [];
          list.push(e.vehicle.vin);
          pubByYard.set(e.vehicle.locationCode, list);
        }
      }

      break;
    }
  }

  return {
    scenario,
    terminal,
    chunks,
    retryLaterExpiries,
    outcomes: summarizeOutcomes(rawOutcomes, pubByYard),
    confirmedFromPriorRoster,
    waitingForVinCount,
  };
}

const joinDiscoveryHost = host<JoinDiscoveryHarness, JoinDiscoveryAct, string, JoinDiscoverySnap>({
  open: () => ({
    last: {
      scenario: null,
      terminal: "idle",
      chunks: 0,
      retryLaterExpiries: [],
      outcomes: [],
      confirmedFromPriorRoster: 0,
      waitingForVinCount: 0,
    },
  }),
  act: async (h, a) => {
    h.last = await runJoinDiscoveryScenario(a.scenario);

    return `${a.scenario}->${h.last.terminal}`;
  },
  observe: (h) => h.last,
});

const JOIN_DISCOVERY_SCENARIOS: readonly JoinDiscoveryScenario[] = [
  "roster_only_ymm_match",
  "roster_only_ymm_mismatch",
  "blank_stock_conflict",
  "stale_directory_retry",
  "permanent_403_bounded",
  "discovered_zero_yards",
];

export const rosterJoinAndDiscovery = test<
  JoinDiscoveryAct,
  Record<string, never>,
  { jd: typeof joinDiscoveryHost }
>({
  id: "crawler-engine-roster-join-discovery",
  maxSteps: 4,
  hosts: { jd: joinDiscoveryHost },
  state: () => ({}),
  cover: {
    "roster-confirmed-preserved": 1,
    "ymm-mismatch-not-confirmed": 1,
    "blank-stock-kept": 1,
    "stale-dir-retried": 1,
    "perm-403-bounded": 1,
    "zero-yards-failed": 1,
  },
  choices: () =>
    JOIN_DISCOVERY_SCENARIOS.map((scenario) => choice<JoinDiscoveryAct>({ scenario }, 1)),
  act(w, a) {
    w.hosts.jd.send(a);
  },
  check(w) {
    const s = w.snapshots.jd;

    if (s.scenario === null) return;

    const yardA = s.outcomes.find((o) => o.code === "yard-a");

    switch (s.scenario) {
      case "roster_only_ymm_match":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            s.confirmedFromPriorRoster === 1 &&
            yardA.publishedVins.includes(makeModel2Vin(101)),
          "m3-roster-confirmed-preserved",
          `Prior roster car with matching YMM was dropped (confirmed=${s.confirmedFromPriorRoster}).`,
        );
        w.collect("roster-confirmed-preserved");
        break;

      case "roster_only_ymm_mismatch":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            s.confirmedFromPriorRoster === 0 &&
            s.waitingForVinCount === 1 &&
            !yardA.publishedVins.includes(makeModel2Vin(101)),
          "m3-ymm-mismatch-not-confirmed",
          `Prior car confirmed despite YMM mismatch (confirmed=${s.confirmedFromPriorRoster}, waiting=${s.waitingForVinCount}).`,
        );
        w.collect("ymm-mismatch-not-confirmed");
        break;

      case "blank_stock_conflict":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 9 &&
            !yardA.publishedVins.includes(makeModel2Vin(900)) &&
            !yardA.publishedVins.includes(makeModel2Vin(901)) &&
            yardA.keptVins.length === 1 &&
            yardA.keptVins.includes(makeModel2Vin(101)),
          "m3-blank-stock-kept-not-matched",
          `Duplicate/blank stocks matched or lost prior car (pub=${String(yardA?.publishedVins.length)}, kept=${String(yardA?.keptVins.length)}).`,
        );
        w.collect("blank-stock-kept");
        break;

      case "stale_directory_retry":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 10,
          "m3-stale-dir-requeued-and-completed",
          `Stale directory did not retry cleanly (terminal=${s.terminal}, pub=${String(yardA?.publishedVins.length)}).`,
        );
        w.collect("stale-dir-retried");
        break;

      case "permanent_403_bounded":
        assert(
          s.terminal === "Failed" &&
            s.chunks === 4 &&
            s.retryLaterExpiries.length === 3 &&
            new Set(s.retryLaterExpiries).size === 1,
          "m3-permanent-403-preserves-lifetime-and-caps",
          `Permanent 403 failed cap or reset lifetime (terminal=${s.terminal}, chunks=${s.chunks}, expiries=${JSON.stringify(s.retryLaterExpiries)}).`,
        );
        w.collect("perm-403-bounded");
        break;

      case "discovered_zero_yards":
        assert(
          s.terminal === "Failed",
          "m3-discovered-zero-yards-fails",
          `Discovered 0 yards ended ${s.terminal} instead of Failed.`,
        );
        w.collect("zero-yards-failed");
        break;
    }
  },
});

// ============================================================================
// Model 4: Pre-Live Hardening (Items a through h)
// ============================================================================

type HardeningScenario =
  | "ten_models_three_short"
  | "page_shortfall_within_tol"
  | "missing_menu_no_yard_total"
  | "missing_menu_with_yard_total"
  | "no_total_single_read"
  | "no_total_two_reads_no_last_open"
  | "no_total_two_reads_no_last_close"
  | "no_total_blank_closing_page"
  | "no_total_two_reads_complete"
  | "no_total_slice_single_read"
  | "unscoped_empty_page_covers_all"
  | "unscoped_closing_page_runs"
  | "missing_prior_car_list"
  | "roster_missing_year_and_make_alias"
  | "cross_day_cursor_discarded"
  | "cached_hit_without_age"
  | "multi_yard_combined_total"
  | "multi_model_shared_cars"
  | "truncated_replay_bundle"
  | "bad_row_tier1_matched_stock"
  | "bad_row_tier1_unmatched_stock"
  | "bad_row_tier2_ymm_only"
  | "bad_row_tier3_unusable"
  | "bad_row_over_30pct_holds"
  | "halfway_broken_table_unread";

type HardeningAct = { readonly scenario: HardeningScenario };

interface HardeningSnap {
  readonly scenario: HardeningScenario | null;
  readonly terminal: "idle" | "Complete" | "Failed" | "RetryLater";
  readonly outcomes: readonly PublishedYardSnap[];
  readonly yardsMissingPriorCarList: readonly string[];
  readonly confirmedFromPriorRoster: number;
  readonly waitingForVinCount: number;
  readonly cachedEmptyRetries: number;
  readonly extraFlag: boolean;
  readonly extraCount: number;
}

interface HardeningHarness {
  last: HardeningSnap;
}

function makeTruncatedRecBundle(): Uint8Array {
  const headerJson = new TextEncoder().encode(
    JSON.stringify({
      version: 1,
      seq: 0,
      source: "pickers",
      day: "2026-12-27",
      runId: "trunc-run",
      chunkSeq: 0,
      transport: "http",
      method: "GET",
      url: "https://m4.test/p1",
      finalUrl: "https://m4.test/p1",
      status: 200,
      fetchedAt: BASE_TIME_MS,
      cfCacheStatus: null,
      ageSeconds: null,
      contentType: "application/json",
      headers: { "content-type": "application/json" },
      requestContentType: null,
      requestBody: null,
      requestBodyTruncated: false,
      requestBodySha256: null,
      rawBytes: 2,
      sha256: "0".repeat(64),
      truncated: true,
    }),
  );

  const gzBody = new Uint8Array(gzipSync(new TextEncoder().encode("{}")));
  const out = new Uint8Array(4 + headerJson.byteLength + 4 + gzBody.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, headerJson.byteLength, false);
  out.set(headerJson, 4);
  view.setUint32(4 + headerJson.byteLength, gzBody.byteLength, false);
  out.set(gzBody, 8 + headerJson.byteLength);

  return out;
}

async function runHardeningScenario(scenario: HardeningScenario): Promise<HardeningSnap> {
  if (scenario === "truncated_replay_bundle") {
    let rejected = false;

    try {
      recordedRunFromBundles([makeTruncatedRecBundle()]);
    } catch (err) {
      rejected = /truncated/iu.test(String(err));
    }

    return {
      scenario,
      terminal: rejected ? "Failed" : "Complete",
      outcomes: [],
      yardsMissingPriorCarList: [],
      confirmedFromPriorRoster: 0,
      waitingForVinCount: 0,
      cachedEmptyRetries: 0,
      extraFlag: rejected,
      extraCount: 0,
    };
  }

  const yardA = makeYardDef("yard-a");
  const yardB = makeYardDef("yard-b");

  if (scenario === "cross_day_cursor_discarded") {
    let p1Reads = 0;

    const priorA = Array.from({ length: 4 }, (_, i) =>
      makeModel2Car(701 + i, "yard-a", "HONDA", "CIVIC", "R-OLD"),
    );

    const def: SourceDefinition<{ readonly car: PlainCar }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA] },
      site: {
        baseUrl: "https://m4.test",
        platform: "tear-m4",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Virtual clock."),
          maxPagesPerChunk: documentedOverride(1, "Pause after page 1."),
        },
      },
      pagination: { kind: "none", reason: "Cross-day cursor test." },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://m4.test/p1",
            expectedMime: "application/json",
            yardCode: "yard-a",
          },
          {
            key: "p2",
            kind: "listing",
            url: "https://m4.test/p2",
            expectedMime: "application/json",
            yardCode: "yard-a",
          },
        ],
        initialState: undefined,
      }),
      read: (page) => {
        if (page.key === "p1") {
          p1Reads += 1;
          const rowLabel = p1Reads >= 2 ? "R-NEW-DAY" : "R-OLD";

          return {
            cars: priorA.slice(0, 2).map((c) => ({
              yardCode: "yard-a",
              identityKey: c.vin,
              row: { car: { ...c, row: rowLabel } },
            })),
          };
        }

        return {
          cars: priorA.slice(2, 4).map((c) => ({
            yardCode: "yard-a",
            identityKey: c.vin,
            row: { car: c },
          })),
        };
      },
      toVehicle: (row, y) => VehicleResult.accepted(toCensus(row.car, y)),
    };

    const okAdapter: TransportAdapter = {
      kind: "http",
      name: "m4-ok",
      send: (req) =>
        Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body: "{}",
          bytes: 2,
        }),
    };

    const store = createInMemoryPartStore();

    const day1 = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-26",
        runId: "cross-day-run",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", okAdapter]]) },
        now: () => BASE_TIME_MS,
        sleep: () => Effect.void,
      }),
    );

    let cursor: EngineCursorEnvelope | null = ChunkRunOutcome.$is("Continue")(day1)
      ? day1.cursor
      : null;

    let updatedRowSeen = false;
    let finalTerm: HardeningSnap["terminal"] = "Failed";

    for (let i = 0; i < 6; i += 1) {
      const out = await Effect.runPromise(
        runEngineChunk({
          definition: def,
          day: "2026-12-27",
          runId: "cross-day-run",
          cursor,
          partStore: store,
          transports: { adapters: new Map([["http", okAdapter]]) },
          now: () => BASE_TIME_MS + 3_600_000,
          sleep: () => Effect.void,
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Complete")(out)) {
        finalTerm = "Complete";

        for (const ref of out.vehicleParts) {
          for (const e of await Effect.runPromise(EngineProgress.readVehiclePart(store, ref))) {
            if (e.vehicle.row === "R-NEW-DAY") updatedRowSeen = true;
          }
        }
      }

      break;
    }

    return {
      scenario,
      terminal: finalTerm,
      outcomes: [],
      yardsMissingPriorCarList: [],
      confirmedFromPriorRoster: 0,
      waitingForVinCount: 0,
      cachedEmptyRetries: 0,
      extraFlag: updatedRowSeen,
      extraCount: p1Reads,
    };
  }

  const twoYards =
    scenario === "unscoped_empty_page_covers_all" ||
    scenario === "unscoped_closing_page_runs" ||
    scenario === "multi_yard_combined_total";

  const yards: YardDefinition[] = twoYards ? [yardA, yardB] : [yardA];

  let priorA: PlainCar[] = Array.from({ length: 10 }, (_, i) =>
    makeModel2Car(
      301 + i,
      "yard-a",
      i < 5 ? "HONDA" : i < 8 ? "FORD" : "TOYOTA",
      i < 5 ? "CIVIC" : i < 8 ? "FOCUS" : "CAMRY",
    ),
  );

  if (scenario === "ten_models_three_short") {
    priorA = Array.from({ length: 110 }, (_, i) => {
      const m = Math.floor(i / 10);

      return makeModel2Car(1000 + i, "yard-a", "HONDA", `M${m}`);
    });
  } else if (scenario === "page_shortfall_within_tol") {
    priorA = Array.from({ length: 20 }, (_, i) =>
      makeModel2Car(401 + i, "yard-a", "HONDA", "CIVIC"),
    );
  } else if (scenario === "multi_model_shared_cars") {
    priorA = Array.from({ length: 16 }, (_, i) =>
      makeModel2Car(501 + i, "yard-a", "FORD", i < 10 ? "F150" : "FSERIES"),
    );
  } else if (scenario === "roster_missing_year_and_make_alias") {
    priorA = [
      { ...makeModel2Car(601, "yard-a", "CHEVROLET", "MALIBU"), year: 2020, stock: "S601" },
      { ...makeModel2Car(602, "yard-a", "HONDA", "CIVIC"), year: 2021, stock: "S602" },
      ...Array.from({ length: 8 }, (_, i) => makeModel2Car(603 + i, "yard-a", "HONDA", "CIVIC")),
    ];
  }

  const priorB: PlainCar[] = Array.from(
    {
      length:
        scenario === "unscoped_closing_page_runs" || scenario === "multi_yard_combined_total"
          ? 5
          : 10,
    },
    (_, i) => makeModel2Car(801 + i, "yard-b", "FORD", "FOCUS"),
  );

  const needsClosing =
    scenario === "page_shortfall_within_tol" ||
    scenario === "no_total_two_reads_no_last_open" ||
    scenario === "no_total_two_reads_no_last_close" ||
    scenario === "no_total_blank_closing_page" ||
    scenario === "no_total_two_reads_complete" ||
    scenario === "unscoped_closing_page_runs";

  const pagination: PaginationStructure = needsClosing
    ? { kind: "paged-list", closingScope: "full-yard" }
    : { kind: "none", reason: "Hardening single-pass scenario." };

  const def: SourceDefinition<{ readonly car: PlainCar }, undefined> = {
    source: "pickers",
    yards: { kind: "static", yards },
    site: {
      baseUrl: "https://m4.test",
      platform: "tear-m4",
      transport: "http",
      limits: { spacingMs: documentedOverride(0, "Virtual clock.") },
    },
    pagination,
    start: () => {
      if (scenario === "ten_models_three_short") {
        return {
          pages: Array.from({ length: 11 }, (_, m) => ({
            key: `m-${m}`,
            kind: "listing" as const,
            url: `https://m4.test/m/${m}`,
            expectedMime: "application/json" as const,
            yardCode: "yard-a",
            slice: { key: `m${m}`, make: "HONDA", model: `M${m}`, advertisedCount: 10 },
          })),
          initialState: undefined,
        };
      }

      if (
        scenario === "missing_menu_no_yard_total" ||
        scenario === "missing_menu_with_yard_total"
      ) {
        const dirPage: PageRequest[] =
          scenario === "missing_menu_with_yard_total"
            ? [
                {
                  key: "dir",
                  kind: "directory",
                  url: "https://m4.test/dir",
                  expectedMime: "application/json",
                },
              ]
            : [];

        return {
          pages: [
            ...dirPage,
            {
              key: "s-honda",
              kind: "listing",
              url: "https://m4.test/honda",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: { key: "honda", make: "HONDA", model: "CIVIC", advertisedCount: 5 },
            },
            {
              key: "s-ford",
              kind: "listing",
              url: "https://m4.test/ford",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: { key: "ford", make: "FORD", model: "FOCUS", advertisedCount: 3 },
            },
          ],
          initialState: undefined,
        };
      }

      if (scenario === "no_total_slice_single_read") {
        return {
          pages: [
            {
              key: "s-honda",
              kind: "listing",
              url: "https://m4.test/honda",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: { key: "honda", make: "HONDA", model: "CIVIC" },
            },
            {
              key: "s-ford",
              kind: "listing",
              url: "https://m4.test/ford",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: { key: "ford", make: "FORD", model: "FOCUS" },
            },
            {
              key: "s-toyota",
              kind: "listing",
              url: "https://m4.test/toyota",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: { key: "toyota", make: "TOYOTA", model: "CAMRY" },
            },
          ],
          initialState: undefined,
        };
      }

      if (scenario === "no_total_blank_closing_page") {
        return {
          pages: [
            {
              key: "p1",
              kind: "listing",
              url: "https://m4.test/p1",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
            {
              key: "p2",
              kind: "listing",
              url: "https://m4.test/p2",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
          ],
          initialState: undefined,
        };
      }

      if (scenario === "unscoped_empty_page_covers_all") {
        return {
          pages: [
            {
              key: "a1",
              kind: "listing",
              url: "https://m4.test/a1",
              expectedMime: "application/json",
              yardCode: "yard-a",
            },
            {
              key: "b1",
              kind: "listing",
              url: "https://m4.test/b1",
              expectedMime: "application/json",
              yardCode: "yard-b",
            },
            {
              key: "shared-empty",
              kind: "listing",
              url: "https://m4.test/shared-empty",
              expectedMime: "application/json",
            },
          ],
          initialState: undefined,
        };
      }

      if (scenario === "unscoped_closing_page_runs" || scenario === "multi_yard_combined_total") {
        return {
          pages: [
            {
              key: "shared",
              kind: "listing",
              url: "https://m4.test/shared",
              expectedMime: "application/json",
            },
          ],
          initialState: undefined,
        };
      }

      if (scenario === "multi_model_shared_cars") {
        return {
          pages: [
            {
              key: "ma",
              kind: "listing",
              url: "https://m4.test/ma",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: { key: "model-a", make: "FORD", model: "F150", advertisedCount: 10 },
            },
            {
              key: "mb",
              kind: "listing",
              url: "https://m4.test/mb",
              expectedMime: "application/json",
              yardCode: "yard-a",
              slice: { key: "model-b", make: "FORD", model: "FSERIES", advertisedCount: 10 },
            },
          ],
          initialState: undefined,
        };
      }

      return {
        pages: [
          {
            key: "a1",
            kind: "listing",
            url: "https://m4.test/a1",
            expectedMime: "application/json",
            yardCode: "yard-a",
          },
        ],
        initialState: undefined,
      };
    },
    read: (page, _body, ctx): ReadOutcome<{ readonly car: PlainCar }, undefined> => {
      if (scenario === "ten_models_three_short" && page.slice !== undefined) {
        const m = Number(page.slice.key.slice(1));
        const base = m * 10;
        const count = m < 10 ? 7 : 10;

        return {
          cars: priorA.slice(base, base + count).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          claimedTotal: { scope: "slice", count: 10 },
        };
      }

      if (scenario === "page_shortfall_within_tol") {
        return {
          cars: priorA.slice(0, 18).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          claimedTotal: { scope: "page", count: 20 },
          isLastPage: true,
        };
      }

      if (
        scenario === "missing_menu_no_yard_total" ||
        scenario === "missing_menu_with_yard_total"
      ) {
        if (page.kind === "directory") return { yardClaimedTotals: { "yard-a": 8 } };
        const subset = page.slice?.key === "honda" ? priorA.slice(0, 5) : priorA.slice(5, 8);

        return {
          cars: subset.map((car) => ({ yardCode: "yard-a", identityKey: car.vin, row: { car } })),
        };
      }

      if (scenario === "no_total_slice_single_read") {
        let subset = priorA.slice(8, 10);

        if (page.slice?.key === "honda") subset = priorA.slice(0, 5);
        else if (page.slice?.key === "ford") subset = priorA.slice(5, 6);

        return {
          cars: subset.map((car) => ({ yardCode: "yard-a", identityKey: car.vin, row: { car } })),
          isLastPage: true,
        };
      }

      if (scenario === "no_total_single_read") {
        return {
          cars: priorA.slice(0, 8).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          isLastPage: true,
        };
      }

      if (scenario === "no_total_two_reads_no_last_open") {
        return {
          cars: priorA.slice(0, 8).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          isLastPage: ctx.isSecondRead,
        };
      }

      if (scenario === "no_total_two_reads_no_last_close") {
        return {
          cars: priorA.slice(0, 8).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          isLastPage: !ctx.isSecondRead,
        };
      }

      if (scenario === "no_total_two_reads_complete") {
        return {
          cars: priorA.slice(0, 8).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          isLastPage: true,
        };
      }

      if (scenario === "no_total_blank_closing_page") {
        if (page.key.endsWith("p1")) {
          return {
            cars: priorA.slice(0, 8).map((car) => ({
              yardCode: "yard-a",
              identityKey: car.vin,
              row: { car },
            })),
          };
        }

        if (ctx.isSecondRead) return { cars: [], isLastPage: true };

        return {
          cars: priorA.slice(8, 9).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          isLastPage: true,
        };
      }

      if (scenario === "unscoped_empty_page_covers_all") {
        if (page.key === "shared-empty") return { cars: [] };
        const src = page.yardCode === "yard-a" ? priorA : priorB;
        const code = page.yardCode ?? "yard-a";

        return {
          cars: src.slice(0, 8).map((car) => ({
            yardCode: code,
            identityKey: car.vin,
            row: { car },
          })),
          claimedTotal: { scope: "yard", count: 8 },
        };
      }

      if (scenario === "unscoped_closing_page_runs") {
        const aCars = ctx.isSecondRead
          ? Array.from({ length: 5 }, (_, i) => makeModel2Car(950 + i, "yard-a", "FORD", "F150"))
          : priorA.slice(0, 5);

        return {
          cars: [
            ...aCars.map((car) => ({ yardCode: "yard-a", identityKey: car.vin, row: { car } })),
            ...priorB
              .slice(0, 5)
              .map((car) => ({ yardCode: "yard-b", identityKey: car.vin, row: { car } })),
          ],
          claimedTotal: { scope: "yard", count: 10 },
        };
      }

      if (scenario === "multi_yard_combined_total") {
        return {
          cars: [
            ...priorA
              .slice(0, 5)
              .map((car) => ({ yardCode: "yard-a", identityKey: car.vin, row: { car } })),
            ...priorB
              .slice(0, 5)
              .map((car) => ({ yardCode: "yard-b", identityKey: car.vin, row: { car } })),
          ],
          claimedTotal: { scope: "yard", count: 10 },
        };
      }

      if (scenario === "multi_model_shared_cars") {
        const subset = page.slice?.key === "model-a" ? priorA.slice(0, 10) : priorA.slice(6, 16);

        return {
          cars: subset.map((car) => ({ yardCode: "yard-a", identityKey: car.vin, row: { car } })),
          claimedTotal: { scope: "slice", count: 10 },
        };
      }

      if (scenario === "roster_missing_year_and_make_alias") {
        const roster = priorA.map((c, idx) => ({
          stockNumber: c.stock,
          year: idx === 1 ? null : c.year,
          make: idx === 0 ? "CHEVY" : c.make,
          model: c.model,
          row: c,
        }));

        const enrich = priorA.slice(2).map((c) => ({
          stockNumber: c.stock,
          vin: c.vin,
          year: c.year,
          make: c.make,
          model: c.model,
          enrichment: c,
        }));

        const joined = AuthoritativeRosterJoin.join({
          yardCode: "yard-a",
          authoritativeRoster: roster,
          enrichmentList: enrich,
          merge: (_r, e) => rosterEnrichmentAgreed({ car: e }),
        });

        return { cars: joined.agreed, enrichmentDiscrepancies: joined.discrepancies };
      }

      if (scenario === "bad_row_tier1_matched_stock") {
        const targetStock = priorA[8]?.stock ?? "S309";

        return {
          cars: priorA.slice(0, 8).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          rejected: [
            {
              yardCode: "yard-a",
              vin: null,
              reason: "invalid-required-fields",
              detail: "Bad VIN cell on matched stock",
              hint: { stockNumber: targetStock },
            },
          ],
          claimedTotal: { scope: "yard", count: 9 },
        };
      }

      if (scenario === "bad_row_tier1_unmatched_stock") {
        return {
          cars: priorA.slice(0, 8).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          rejected: [
            {
              yardCode: "yard-a",
              vin: null,
              reason: "invalid-required-fields",
              detail: "New car bad VIN with unknown stock",
              hint: { stockNumber: "S-UNKNOWN-999" },
            },
          ],
          claimedTotal: { scope: "yard", count: 9 },
        };
      }

      if (scenario === "bad_row_tier2_ymm_only") {
        // priorA: 0..4 HONDA CIVIC, 5..7 FORD FOCUS, 8..9 TOYOTA CAMRY
        // Read 0..3 (miss 4 HONDA), 5..6 (miss 7 FORD), 8..8 (miss 9 TOYOTA) = 7 cars + 1 FORD FOCUS bad row = 8
        const readCars = [...priorA.slice(0, 4), ...priorA.slice(5, 7), ...priorA.slice(8, 9)];

        return {
          cars: readCars.map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          rejected: [
            {
              yardCode: "yard-a",
              vin: null,
              reason: "invalid-required-fields",
              detail: "YMM-only bad row",
              hint: { year: priorA[7]?.year, make: "FORD", model: "FOCUS" },
            },
          ],
          claimedTotal: { scope: "yard", count: 8 },
        };
      }

      if (scenario === "bad_row_tier3_unusable") {
        return {
          cars: priorA.slice(0, 8).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          rejected: [
            {
              yardCode: "yard-a",
              vin: null,
              reason: "invalid-required-fields",
              detail: "Completely garbled row with no usable fields",
            },
          ],
          claimedTotal: { scope: "yard", count: 9 },
        };
      }

      if (scenario === "bad_row_over_30pct_holds") {
        return {
          cars: priorA.slice(0, 6).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          rejected: Array.from({ length: 4 }, (_, idx) => ({
            yardCode: "yard-a",
            vin: null,
            reason: "invalid-required-fields" as const,
            detail: `Unmatched bad row ${idx}`,
            hint: { stockNumber: `S-NEW-BAD-${idx}` },
          })),
          claimedTotal: { scope: "yard", count: 10 },
        };
      }

      if (scenario === "halfway_broken_table_unread") {
        return {
          cars: priorA.slice(0, 8).map((car) => ({
            yardCode: "yard-a",
            identityKey: car.vin,
            row: { car },
          })),
          unreadable: {
            yardCode: "yard-a",
            sliceKey: "__yard__",
            reason: "HTML table broke halfway through parsing",
          },
          claimedTotal: { scope: "yard", count: 10 },
        };
      }

      return {
        cars: priorA.slice(0, 8).map((car) => ({
          yardCode: "yard-a",
          identityKey: car.vin,
          row: { car },
        })),
        claimedTotal: { scope: "yard", count: 8 },
      };
    },
    toVehicle: (row, y) => VehicleResult.accepted(toCensus(row.car, y)),
  };

  const adapter: TransportAdapter = {
    kind: "http",
    name: "m4-adapter",
    send: (req) =>
      Effect.succeed({
        status: 200,
        finalUrl: req.url,
        headers:
          scenario === "cached_hit_without_age"
            ? { "content-type": "application/json", "cf-cache-status": "HIT" }
            : { "content-type": "application/json" },
        body: "{}",
        bytes: 2,
      }),
  };

  const partStore = createInMemoryPartStore();
  let cursor: EngineCursorEnvelope | null = null;
  let clockMs = BASE_TIME_MS;
  let terminal: HardeningSnap["terminal"] = "Failed";
  let rawOutcomes: readonly YardOutcome[] = [];
  let yardsMissingPriorCarList: readonly string[] = [];
  let confirmedFromPriorRoster = 0;
  let waitingForVinCount = 0;
  let cachedEmptyRetries = 0;
  const pubByYard = new Map<string, string[]>();

  const priorState =
    scenario === "missing_prior_car_list"
      ? { priorCountsByYard: new Map([["yard-a", 10]]) }
      : {
          priorCountsByYard: new Map(
            twoYards
              ? [
                  ["yard-a", priorA.length],
                  ["yard-b", priorB.length],
                ]
              : [["yard-a", priorA.length]],
          ),
          priorVehiclesByYard: new Map(
            twoYards
              ? [
                  ["yard-a", priorA.map((c) => toCensus(c, yardA))],
                  ["yard-b", priorB.map((c) => toCensus(c, yardB))],
                ]
              : [["yard-a", priorA.map((c) => toCensus(c, yardA))]],
          ),
        };

  for (let i = 0; i < 6; i += 1) {
    const out: ChunkRunOutcome = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: `m4-${scenario}`,
        cursor: cursor === null ? null : structuredClone(cursor),
        partStore,
        transports: { adapters: new Map([["http", adapter]]) },
        priorState,
        now: () => clockMs,
        sleep: (ms) =>
          Effect.sync(() => {
            clockMs += ms;
          }),
      }),
    );

    cachedEmptyRetries += out.diagnostics.cachedEmptyRetries;

    if (ChunkRunOutcome.$is("Continue")(out)) {
      cursor = out.cursor;
      continue;
    }

    if (ChunkRunOutcome.$is("RetryLater")(out)) {
      terminal = "RetryLater";
      rawOutcomes = out.outcomes;
      yardsMissingPriorCarList = out.diagnostics.yardsMissingPriorCarList;
      break;
    }

    if (ChunkRunOutcome.$is("Failed")(out)) {
      terminal = "Failed";
      rawOutcomes = out.outcomes;
      yardsMissingPriorCarList = out.diagnostics.yardsMissingPriorCarList;
      break;
    }

    if (ChunkRunOutcome.$is("Complete")(out)) {
      terminal = "Complete";
      rawOutcomes = out.outcomes;
      yardsMissingPriorCarList = out.diagnostics.yardsMissingPriorCarList;
      confirmedFromPriorRoster = out.diagnostics.confirmedFromPriorRoster;
      waitingForVinCount = out.diagnostics.waitingForVinCount;

      for (const ref of out.vehicleParts) {
        for (const e of await Effect.runPromise(EngineProgress.readVehiclePart(partStore, ref))) {
          const list = pubByYard.get(e.vehicle.locationCode) ?? [];
          list.push(e.vehicle.vin);
          pubByYard.set(e.vehicle.locationCode, list);
        }
      }

      break;
    }
  }

  return {
    scenario,
    terminal,
    outcomes: summarizeOutcomes(rawOutcomes, pubByYard),
    yardsMissingPriorCarList,
    confirmedFromPriorRoster,
    waitingForVinCount,
    cachedEmptyRetries,
    extraFlag: false,
    extraCount: 0,
  };
}

const hardeningHost = host<HardeningHarness, HardeningAct, string, HardeningSnap>({
  open: () => ({
    last: {
      scenario: null,
      terminal: "idle",
      outcomes: [],
      yardsMissingPriorCarList: [],
      confirmedFromPriorRoster: 0,
      waitingForVinCount: 0,
      cachedEmptyRetries: 0,
      extraFlag: false,
      extraCount: 0,
    },
  }),
  act: async (h, a) => {
    h.last = await runHardeningScenario(a.scenario);

    return `${a.scenario}->${h.last.terminal}`;
  },
  observe: (h) => h.last,
});

const HARDENING_SCENARIOS: readonly HardeningScenario[] = [
  "ten_models_three_short",
  "page_shortfall_within_tol",
  "missing_menu_no_yard_total",
  "missing_menu_with_yard_total",
  "no_total_single_read",
  "no_total_two_reads_no_last_open",
  "no_total_two_reads_no_last_close",
  "no_total_blank_closing_page",
  "no_total_two_reads_complete",
  "no_total_slice_single_read",
  "unscoped_empty_page_covers_all",
  "unscoped_closing_page_runs",
  "missing_prior_car_list",
  "roster_missing_year_and_make_alias",
  "cross_day_cursor_discarded",
  "cached_hit_without_age",
  "multi_yard_combined_total",
  "multi_model_shared_cars",
  "truncated_replay_bundle",
  "bad_row_tier1_matched_stock",
  "bad_row_tier1_unmatched_stock",
  "bad_row_tier2_ymm_only",
  "bad_row_tier3_unusable",
  "bad_row_over_30pct_holds",
  "halfway_broken_table_unread",
];

export const preLiveHardening = test<
  HardeningAct,
  Record<string, never>,
  { h: typeof hardeningHost }
>({
  id: "crawler-engine-prelive-hardening",
  maxSteps: 6,
  hosts: { h: hardeningHost },
  state: () => ({}),
  cover: {
    "a-tolerance-never-proves-gone": 1,
    "b-missing-menu-kept": 1,
    "c-no-total-requires-two-reads": 1,
    "d-unscoped-covers-all": 1,
    "e-missing-prior-flagged": 1,
    "f-roster-fuzzy-confirmed": 1,
    "g-cross-day-and-hit-no-age": 1,
    "h-sum-multimodel-truncated": 1,
    "bad-row-tiers": 1,
  },
  choices: () => HARDENING_SCENARIOS.map((scenario) => choice<HardeningAct>({ scenario }, 1)),
  act(w, a) {
    w.hosts.h.send(a);
  },
  check(w) {
    const s = w.snapshots.h;

    if (s.scenario === null) return;

    const yardA = s.outcomes.find((o) => o.code === "yard-a");
    const yardB = s.outcomes.find((o) => o.code === "yard-b");

    switch (s.scenario) {
      case "ten_models_three_short":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 80 &&
            yardA.keptVins.length === 30 &&
            yardA.provedGoneVins.length === 0,
          "m4-a-ten-models-three-short",
          `Tolerance wrongly proved cars gone: pub=${String(yardA?.publishedVins.length)} kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("a-tolerance-never-proves-gone");
        break;

      case "page_shortfall_within_tol":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 18 &&
            yardA.keptVins.length === 2 &&
            yardA.provedGoneVins.length === 0,
          "m4-a-page-shortfall-keeps-unseen",
          `Page shortfall within tolerance proved cars gone: kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("a-tolerance-never-proves-gone");
        break;

      case "missing_menu_no_yard_total":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 8 &&
            yardA.keptVins.length === 2 &&
            yardA.provedGoneVins.length === 0,
          "m4-b-missing-menu-kept",
          `Missing menu slice proved cars gone: kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("b-missing-menu-kept");
        break;

      case "missing_menu_with_yard_total":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 8 &&
            yardA.keptVins.length === 0 &&
            yardA.provedGoneVins.length === 2,
          "m4-b-missing-menu-with-total-proves-gone",
          `Complete yard total failed to prove missing menu slice gone: kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("b-missing-menu-kept");
        break;

      case "no_total_single_read":
      case "no_total_two_reads_no_last_open":
      case "no_total_two_reads_no_last_close":
      case "no_total_slice_single_read":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 8 &&
            yardA.keptVins.length === 2 &&
            yardA.provedGoneVins.length === 0,
          `m4-c-${s.scenario}`,
          `No-total scenario ${s.scenario} wrongly proved cars gone: pub=${String(yardA?.publishedVins.length)} kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("c-no-total-requires-two-reads");
        break;

      case "no_total_blank_closing_page":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 9 &&
            yardA.keptVins.length === 1 &&
            yardA.provedGoneVins.length === 0,
          "m4-c-no_total_blank_closing_page",
          `Blank closing page dropped opening car or proved gone: pub=${String(yardA?.publishedVins.length)} kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("c-no-total-requires-two-reads");
        break;

      case "no_total_two_reads_complete":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 8 &&
            yardA.keptVins.length === 0 &&
            yardA.provedGoneVins.length === 2,
          "m4-c-no-total-two-complete-reads-proves-gone",
          `Two complete no-total reads to last page failed to prove gone: kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("c-no-total-requires-two-reads");
        break;

      case "unscoped_empty_page_covers_all":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardB?.status === "AcceptedYard" &&
            yardA.keptVins.length === 2 &&
            yardA.provedGoneVins.length === 0 &&
            yardB.keptVins.length === 2 &&
            yardB.provedGoneVins.length === 0,
          "m4-d-unscoped-empty-covers-all",
          `Unscoped empty page failed to cover all yards: A(kept=${String(yardA?.keptVins.length)},gone=${String(yardA?.provedGoneVins.length)}) B(kept=${String(yardB?.keptVins.length)},gone=${String(yardB?.provedGoneVins.length)}).`,
        );
        w.collect("d-unscoped-covers-all");
        break;

      case "unscoped_closing_page_runs":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "KeptYard" &&
            yardA.reason === "second-read-drift" &&
            yardB?.status === "AcceptedYard",
          "m4-d-unscoped-closing-runs",
          `Unscoped closing read did not catch drift on yard-a: A=${String(yardA?.status)}/${String(yardA?.reason)} B=${String(yardB?.status)}.`,
        );
        w.collect("d-unscoped-covers-all");
        break;

      case "missing_prior_car_list":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.priorCarListMissing &&
            s.yardsMissingPriorCarList.includes("yard-a") &&
            yardA.provedGoneVins.length === 0,
          "m4-e-missing-prior-car-list-flagged",
          `Missing prior car list was not flagged: flag=${String(yardA?.priorCarListMissing)} diag=${JSON.stringify(s.yardsMissingPriorCarList)}.`,
        );
        w.collect("e-missing-prior-flagged");
        break;

      case "roster_missing_year_and_make_alias":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            s.confirmedFromPriorRoster === 2 &&
            s.waitingForVinCount === 0 &&
            yardA.publishedVins.length === 10,
          "m4-f-roster-missing-year-and-make-alias",
          `Roster stock without VIN failed on missing year or make alias: confirmed=${s.confirmedFromPriorRoster} waiting=${s.waitingForVinCount}.`,
        );
        w.collect("f-roster-fuzzy-confirmed");
        break;

      case "cross_day_cursor_discarded":
        assert(
          s.terminal === "Complete" && s.extraFlag && s.extraCount === 2,
          "m4-g-cross-day-cursor-discarded",
          `Cross-day cursor was reused instead of discarded (p1Reads=${s.extraCount}, updated=${String(s.extraFlag)}).`,
        );
        w.collect("g-cross-day-and-hit-no-age");
        break;

      case "cached_hit_without_age":
        assert(
          s.terminal !== "Complete" &&
            yardA?.status !== "AcceptedYard" &&
            s.cachedEmptyRetries >= 1,
          "m4-g-cached-hit-without-age-not-fresh",
          `Cached HIT without Age was accepted as fresh (terminal=${s.terminal}, retries=${s.cachedEmptyRetries}).`,
        );
        w.collect("g-cross-day-and-hit-no-age");
        break;

      case "multi_yard_combined_total":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardB?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 5 &&
            yardB.publishedVins.length === 5,
          "m4-h-multi-yard-sum-total",
          `Combined two-yard total held yards: A=${String(yardA?.status)} B=${String(yardB?.status)}.`,
        );
        w.collect("h-sum-multimodel-truncated");
        break;

      case "multi_model_shared_cars":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 16,
          "m4-h-multi-model-shared-cars",
          `4 cars listed under 2 models held yard: terminal=${s.terminal} status=${String(yardA?.status)} pub=${String(yardA?.publishedVins.length)}.`,
        );
        w.collect("h-sum-multimodel-truncated");
        break;

      case "truncated_replay_bundle":
        assert(
          s.extraFlag,
          "m4-h-truncated-replay-bundle-rejected",
          "Truncated .rec bundle was not rejected by recordedRunFromBundles.",
        );
        w.collect("h-sum-multimodel-truncated");
        break;

      case "bad_row_tier1_matched_stock":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 8 &&
            yardA.keptVins.length === 1 &&
            yardA.keptVins.includes(makeModel2Vin(309)) &&
            yardA.provedGoneVins.length === 1 &&
            yardA.provedGoneVins.includes(makeModel2Vin(310)),
          "m4-bad-row-tier1-matched-stock",
          `Matched-stock bad row protected wrong set: kept=${JSON.stringify(yardA?.keptVins)} gone=${JSON.stringify(yardA?.provedGoneVins)}.`,
        );
        w.collect("bad-row-tiers");
        break;

      case "bad_row_tier1_unmatched_stock":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 8 &&
            yardA.keptVins.length === 0 &&
            yardA.provedGoneVins.length === 2,
          "m4-bad-row-tier1-unmatched-protects-nobody",
          `Unmatched-stock bad row must protect nobody: kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("bad-row-tiers");
        break;

      case "bad_row_tier2_ymm_only":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 7 &&
            yardA.keptVins.length === 1 &&
            yardA.keptVins.includes(makeModel2Vin(308)) &&
            yardA.provedGoneVins.length === 2,
          "m4-bad-row-tier2-ymm-only",
          `YMM-only bad row protected wrong cars: kept=${JSON.stringify(yardA?.keptVins)} gone=${JSON.stringify(yardA?.provedGoneVins)}.`,
        );
        w.collect("bad-row-tiers");
        break;

      case "bad_row_tier3_unusable":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 8 &&
            yardA.keptVins.length === 2 &&
            yardA.provedGoneVins.length === 0,
          "m4-bad-row-tier3-unusable-protects-all",
          `Unusable bad row must protect every unseen prior car in part: kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("bad-row-tiers");
        break;

      case "bad_row_over_30pct_holds":
        assert(
          s.terminal !== "Complete" && yardA?.status !== "AcceptedYard",
          "m4-bad-row-over-30pct-holds",
          `40% bad rows must hold yard, got ${s.terminal}/${String(yardA?.status)}.`,
        );
        w.collect("bad-row-tiers");
        break;

      case "halfway_broken_table_unread":
        assert(
          s.terminal === "Complete" &&
            yardA?.status === "AcceptedYard" &&
            yardA.publishedVins.length === 8 &&
            yardA.keptVins.length === 2 &&
            yardA.provedGoneVins.length === 0,
          "m4-halfway-broken-table-keeps-all-unseen",
          `Halfway-broken table did not keep all unseen prior cars: kept=${String(yardA?.keptVins.length)} gone=${String(yardA?.provedGoneVins.length)}.`,
        );
        w.collect("bad-row-tiers");
        break;
    }
  },
});
