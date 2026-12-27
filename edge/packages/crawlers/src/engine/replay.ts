import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import type { LimitOverrideError } from "./limits.ts";
import {
  EngineProgress,
  createInMemoryPartStore,
  type CompletedPageReceipt,
  type EngineCounts,
  type EngineCursorEnvelope,
  type InMemoryPartStore,
  type ObservedVinEntry,
  type PartStoreError,
  type StagedVehicleEntry,
} from "./progress.ts";
import type {
  CensusVehicle,
  IngestionDay,
  IngestionSource,
  JsonValue,
  KeptYardReason,
  SourceDefinition,
  TransportKind,
  YardOutcome,
} from "./public.ts";
import {
  ChunkRunOutcome,
  runEngineChunk,
  type PriorRunSnapshot,
  type RejectedVehicleDiagnostic,
} from "./runner.ts";
import {
  createHttpTransportAdapter,
  type FetchLike,
  type TransportAdapter,
  type TransportRegistry,
} from "./transport.ts";

// ============================================================================
// 1. Recorded Page Envelopes & Strict Offline Replay (Via Real HTTP Adapter)
// ============================================================================

export interface RecordedPageEnvelope {
  readonly version: 1;
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly chunkSeq: number;
  readonly pageSeq: number;
  readonly capturedAt: number;
  readonly transport: TransportKind;
  readonly request: {
    readonly method: string;
    readonly url: string;
    readonly contentType: string | null;
    readonly bodySha256: string | null;
    readonly bodyPreview: string | null;
    readonly headers: Readonly<Record<string, string>>;
  };
  readonly response: {
    readonly status: number;
    readonly finalUrl: string;
    readonly redirected: boolean;
    readonly contentType: string | null;
    readonly headers: Readonly<Record<string, string>>;
    readonly rawBytes: number;
    readonly compressedBytes: number;
    readonly bodySha256: string;
    readonly bodyKey: string;
    readonly truncated: boolean;
  };
  readonly durationMs: number;
}

export interface RecordedPageEntry {
  readonly envelope: RecordedPageEnvelope;
  readonly bodyText: string;
}

export interface RecordedRun {
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly pages: readonly RecordedPageEntry[];
}

export interface ReplayInput<TRow, TState extends JsonValue | undefined> {
  readonly definition: SourceDefinition<TRow, TState>;
  readonly recording: RecordedRun;
  readonly priorState?: PriorRunSnapshot | undefined;
  readonly baseTimeMs?: number | undefined;
  readonly maxChunks?: number | undefined;
  /** Advance past Defer / RetryLater outcomes up to this many times (default: 4). */
  readonly maxTransientAdvances?: number | undefined;
  /** Optional hook wrapping the strict recorded FetchLike (used by test fault harnesses). */
  readonly wrapFetch?: ((baseFetch: FetchLike) => FetchLike) | undefined;
  /** Optional clock hook invoked before each chunk (used by test expiry harnesses). */
  readonly onBeforeChunk?: ((chunkIdx: number, clockMs: number) => number) | undefined;
  readonly cursorWarnBytes?: number | undefined;
  readonly cursorSoftLimitBytes?: number | undefined;
}

export interface ReplayResult {
  readonly chunksExecuted: number;
  readonly totalRestartsFromExpiry: number;
  readonly cachedEmptyRetries: number;
  readonly cachedEmptyPreserved: number;
  readonly cursorSpilledToR2: boolean;
  readonly deferCount: number;
  readonly retryLaterCount: number;
  readonly finalOutcome: ChunkRunOutcome;
  readonly vehicles: readonly StagedVehicleEntry[];
  readonly receipts: readonly CompletedPageReceipt[];
  readonly observedVins: readonly ObservedVinEntry[];
  readonly rejectedDetails: readonly RejectedVehicleDiagnostic[];
  readonly warnings: readonly string[];
  readonly partStore: InMemoryPartStore;
  readonly requestsServed: number;
}

function exactRequestKey(method: string, url: string, body: string): string {
  return `${method.toUpperCase()}::${url}::${body}`;
}

function createStrictRecordedFetch(recording: RecordedRun, onServe: () => void): FetchLike {
  const queues = new Map<string, RecordedPageEntry[]>();

  for (const entry of recording.pages) {
    const key = exactRequestKey(
      entry.envelope.request.method,
      entry.envelope.request.url,
      entry.envelope.request.bodyPreview ?? "",
    );

    const queue = queues.get(key);

    if (queue === undefined) {
      queues.set(key, [entry]);
    } else {
      queue.push(entry);
    }
  }

  return async (input, init) => {
    onServe();
    const url = input instanceof URL ? input.href : input;
    const method = (init?.method ?? "GET").toUpperCase();
    const bodyText = init?.body !== undefined && init.body !== null ? String(init.body) : "";
    const key = exactRequestKey(method, url, bodyText);
    const queue = queues.get(key);
    const next = queue?.shift();

    // Strict matching: unmatched request or missing closing page MUST fail (never reuse opening!).
    if (next === undefined) {
      throw new Error(`Strict replay miss: no remaining recorded response for ${method} ${url}.`);
    }

    const headers = new Headers(next.envelope.response.headers);

    const response = new Response(next.bodyText, {
      status: next.envelope.response.status,
      headers,
    });

    if (next.envelope.response.finalUrl !== url) {
      Object.defineProperty(response, "url", { value: next.envelope.response.finalUrl });
    }

    return response;
  };
}

export function replayRecordedRun<TRow, TState extends JsonValue | undefined>(
  input: ReplayInput<TRow, TState>,
): Effect.Effect<ReplayResult, LimitOverrideError | PartStoreError> {
  return Effect.gen(function* () {
    const partStore = createInMemoryPartStore();
    let clockMs = input.baseTimeMs ?? Date.parse(`${input.recording.day}T06:00:00.000Z`);
    let requestsServed = 0;

    const baseFetch = createStrictRecordedFetch(input.recording, () => {
      requestsServed += 1;
    });

    const fetchImpl = input.wrapFetch !== undefined ? input.wrapFetch(baseFetch) : baseFetch;
    const realHttpAdapter = createHttpTransportAdapter(fetchImpl);

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([
        ["http", realHttpAdapter],
        ["proxy", { ...realHttpAdapter, kind: "proxy", name: "replay-proxy" }],
        ["browser", { ...realHttpAdapter, kind: "browser", name: "replay-browser" }],
      ]),
    };

    let cursor: EngineCursorEnvelope | null = null;
    let chunksExecuted = 0;
    let totalRestartsFromExpiry = 0;
    let cachedEmptyRetries = 0;
    let cachedEmptyPreserved = 0;
    let cursorSpilledToR2 = false;
    let deferCount = 0;
    let retryLaterCount = 0;
    const warnings: string[] = [];
    const rejectedDetails: RejectedVehicleDiagnostic[] = [];
    const maxChunks = input.maxChunks ?? 200;
    const maxTransientAdvances = input.maxTransientAdvances ?? 4;
    let transientAdvances = 0;
    let finalOutcome: ChunkRunOutcome | null = null;

    while (chunksExecuted < maxChunks) {
      if (input.onBeforeChunk !== undefined) {
        clockMs = input.onBeforeChunk(chunksExecuted, clockMs);
      }

      const clonedCursor: EngineCursorEnvelope | null =
        cursor === null ? null : structuredClone(cursor);

      const outcome: ChunkRunOutcome = yield* runEngineChunk({
        definition: input.definition,
        day: input.recording.day,
        runId: input.recording.runId,
        cursor: clonedCursor,
        partStore,
        transports,
        priorState: input.priorState,
        now: () => clockMs,
        sleep: (ms) =>
          Effect.sync(() => {
            clockMs += ms;
          }),
        onWarning: (warning) => {
          warnings.push(warning);
        },
        cursorWarnBytes: input.cursorWarnBytes,
        cursorSoftLimitBytes: input.cursorSoftLimitBytes,
      });

      chunksExecuted += 1;

      if (outcome.diagnostics.restartedFromExpiry) totalRestartsFromExpiry += 1;
      cachedEmptyRetries += outcome.diagnostics.cachedEmptyRetries;
      cachedEmptyPreserved += outcome.diagnostics.cachedEmptyPreserved;

      if (outcome.diagnostics.cursorSpilledToR2) cursorSpilledToR2 = true;

      for (const detail of outcome.diagnostics.rejectedDetails) {
        rejectedDetails.push(detail);
      }

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Defer")(outcome)) {
        deferCount += 1;

        if (transientAdvances < maxTransientAdvances) {
          transientAdvances += 1;
          clockMs += outcome.deferMs;
          cursor = outcome.cursor;
          continue;
        }
      }

      if (ChunkRunOutcome.$is("RetryLater")(outcome)) {
        retryLaterCount += 1;

        if (transientAdvances < maxTransientAdvances) {
          transientAdvances += 1;
          clockMs += outcome.retryAfterMs;
          cursor = outcome.cursor;
          continue;
        }
      }

      finalOutcome = outcome;
      break;
    }

    if (finalOutcome === null) {
      finalOutcome = ChunkRunOutcome.Failed({
        cursor,
        reason: `Replay exceeded maxChunks (${maxChunks}) without reaching a terminal outcome.`,
        outcomes: [],
        diagnostics: {
          warnings,
          restartedFromExpiry: totalRestartsFromExpiry > 0,
          cachedEmptyRetries,
          cachedEmptyPreserved,
          rejectedDetails,
          cursorSpilledToR2,
          pagesExecutedThisChunk: 0,
          waitingForVinCount: 0,
          enrichmentOnlyDroppedCount: 0,
          confirmedFromPriorRoster: 0,
          conflictCount: 0,
        },
      });
    }

    const vehicles: StagedVehicleEntry[] = [];
    const receipts: CompletedPageReceipt[] = [];
    const observedVins: ObservedVinEntry[] = [];

    if (ChunkRunOutcome.$is("Complete")(finalOutcome)) {
      for (const ref of finalOutcome.vehicleParts) {
        for (const entry of yield* EngineProgress.readVehiclePart(partStore, ref)) {
          vehicles.push(entry);
        }
      }

      for (const ref of finalOutcome.receiptParts) {
        for (const entry of yield* EngineProgress.readReceiptPart(partStore, ref)) {
          receipts.push(entry);
        }
      }

      for (const ref of finalOutcome.observedVinParts) {
        for (const entry of yield* EngineProgress.readObservedVinPart(partStore, ref)) {
          observedVins.push(entry);
        }
      }
    }

    return {
      chunksExecuted,
      totalRestartsFromExpiry,
      cachedEmptyRetries,
      cachedEmptyPreserved,
      cursorSpilledToR2,
      deferCount,
      retryLaterCount,
      finalOutcome,
      vehicles,
      receipts,
      observedVins,
      rejectedDetails,
      warnings,
      partStore,
      requestsServed,
    };
  });
}

// ============================================================================
// 2. Strict List-Based Parity Comparison (Vehicles, Yards, Kept Reasons, Rejects)
// ============================================================================

export type CensusFieldValue = string | number | null | undefined;

export interface ParityFieldMismatch {
  readonly vin: string;
  readonly field: keyof CensusVehicle;
  readonly legacyValue: CensusFieldValue;
  readonly engineValue: CensusFieldValue;
}

export interface ParityYardOutcomeSummary {
  readonly status: YardOutcome["_tag"];
  readonly keptReason?: KeptYardReason | undefined;
  readonly keptVehicleVins?: readonly string[] | undefined;
}

export interface ParityRunSnapshot {
  readonly vehicles: readonly CensusVehicle[];
  readonly yardOutcomes: ReadonlyMap<string, ParityYardOutcomeSummary>;
  readonly rejectedVins?: readonly string[] | undefined;
  readonly counts: EngineCounts;
}

export interface ParityDiff {
  readonly missingVehicles: readonly { readonly vin: string; readonly yardCode: string }[];
  readonly extraVehicles: readonly { readonly vin: string; readonly yardCode: string }[];
  readonly duplicateCountMismatches: readonly {
    readonly vin: string;
    readonly yardCode: string;
    readonly legacyCount: number;
    readonly engineCount: number;
  }[];
  readonly fieldMismatches: readonly ParityFieldMismatch[];
  readonly yardOutcomeMismatches: readonly {
    readonly code: string;
    readonly legacy: string;
    readonly engine: string;
  }[];
  readonly rejectedVinDiffs: {
    readonly missing: readonly string[];
    readonly extra: readonly string[];
  };
  readonly countDiffs: Readonly<
    Record<string, { readonly legacy: number; readonly engine: number }>
  >;
}

export interface ParityReport {
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly exactMatch: boolean;
  readonly diff: ParityDiff;
  readonly legacyCounts: EngineCounts;
  readonly engineCounts: EngineCounts;
}

const VEHICLE_PARITY_FIELDS: readonly (keyof CensusVehicle)[] = [
  "source",
  "vin",
  "year",
  "make",
  "model",
  "sourceMake",
  "sourceModel",
  "color",
  "stockNumber",
  "imageUrl",
  "availableDate",
  "locationCode",
  "locationName",
  "locationCity",
  "state",
  "stateAbbr",
  "lat",
  "lng",
  "section",
  "row",
  "space",
  "detailsUrl",
  "partsUrl",
  "pricesUrl",
  "engine",
  "trim",
  "transmission",
];

export function yardSummariesFromOutcomes(
  outcomes: readonly YardOutcome[],
): ReadonlyMap<string, ParityYardOutcomeSummary> {
  const map = new Map<string, ParityYardOutcomeSummary>();

  for (const outcome of outcomes) {
    VerifiedYardOutcomes.$match(outcome, {
      AcceptedYard: ({ yard, keptVehicles }) => {
        map.set(yard.code, {
          status: "AcceptedYard",
          keptVehicleVins: keptVehicles.map((k) => k.vin).sort(),
        });
      },
      KeptYard: ({ code, reason }) => {
        map.set(code, { status: "KeptYard", keptReason: reason });
      },
    });
  }

  return map;
}

function summarizeYardParity(summary: ParityYardOutcomeSummary | undefined): string {
  if (summary === undefined) return "MISSING";

  if (summary.status === "KeptYard") return `KeptYard:${summary.keptReason ?? "unknown"}`;

  const kept = [...(summary.keptVehicleVins ?? [])].sort().join(",");

  return `AcceptedYard:kept=[${kept}]`;
}

function groupByYardVin(vehicles: readonly CensusVehicle[]): Map<string, CensusVehicle[]> {
  const lists = new Map<string, CensusVehicle[]>();

  for (const vehicle of vehicles) {
    const key = `${vehicle.locationCode}::${vehicle.vin}`;
    const list = lists.get(key);

    if (list === undefined) lists.set(key, [vehicle]);
    else list.push(vehicle);
  }

  return lists;
}

export function compareParity(input: {
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly legacy: ParityRunSnapshot;
  readonly engine: ParityRunSnapshot;
}): ParityReport {
  const legacyLists = groupByYardVin(input.legacy.vehicles);
  const engineLists = groupByYardVin(input.engine.vehicles);

  const missingVehicles: { readonly vin: string; readonly yardCode: string }[] = [];
  const extraVehicles: { readonly vin: string; readonly yardCode: string }[] = [];

  const duplicateCountMismatches: {
    readonly vin: string;
    readonly yardCode: string;
    readonly legacyCount: number;
    readonly engineCount: number;
  }[] = [];

  const fieldMismatches: ParityFieldMismatch[] = [];

  for (const [key, legacyGroup] of legacyLists) {
    const engineGroup = engineLists.get(key);
    const firstLegacy = legacyGroup[0];

    if (firstLegacy === undefined) continue;

    if (engineGroup === undefined || engineGroup.length === 0) {
      missingVehicles.push({ vin: firstLegacy.vin, yardCode: firstLegacy.locationCode });
      continue;
    }

    if (legacyGroup.length !== engineGroup.length) {
      duplicateCountMismatches.push({
        vin: firstLegacy.vin,
        yardCode: firstLegacy.locationCode,
        legacyCount: legacyGroup.length,
        engineCount: engineGroup.length,
      });
    }

    const firstEngine = engineGroup[0];

    if (firstEngine !== undefined) {
      for (const field of VEHICLE_PARITY_FIELDS) {
        if (firstLegacy[field] !== firstEngine[field]) {
          fieldMismatches.push({
            vin: firstLegacy.vin,
            field,
            legacyValue: firstLegacy[field],
            engineValue: firstEngine[field],
          });
        }
      }
    }
  }

  for (const [key, engineGroup] of engineLists) {
    const firstEngine = engineGroup[0];

    if (!legacyLists.has(key) && firstEngine !== undefined) {
      extraVehicles.push({ vin: firstEngine.vin, yardCode: firstEngine.locationCode });
    }
  }

  const allYards = new Set([
    ...input.legacy.yardOutcomes.keys(),
    ...input.engine.yardOutcomes.keys(),
  ]);

  const yardOutcomeMismatches: {
    readonly code: string;
    readonly legacy: string;
    readonly engine: string;
  }[] = [];

  for (const code of allYards) {
    const legacySummary = summarizeYardParity(input.legacy.yardOutcomes.get(code));
    const engineSummary = summarizeYardParity(input.engine.yardOutcomes.get(code));

    if (legacySummary !== engineSummary) {
      yardOutcomeMismatches.push({ code, legacy: legacySummary, engine: engineSummary });
    }
  }

  const legacyRej = new Set(input.legacy.rejectedVins ?? []);
  const engineRej = new Set(input.engine.rejectedVins ?? []);
  const missingRej = [...legacyRej].filter((v) => !engineRej.has(v)).sort();
  const extraRej = [...engineRej].filter((v) => !legacyRej.has(v)).sort();

  const countDiffs: Record<string, { readonly legacy: number; readonly engine: number }> = {};

  for (const field of ["raw", "accepted", "rejected", "duplicates"] as const) {
    if (input.legacy.counts[field] !== input.engine.counts[field]) {
      countDiffs[field] = {
        legacy: input.legacy.counts[field],
        engine: input.engine.counts[field],
      };
    }
  }

  const exactMatch =
    missingVehicles.length === 0 &&
    extraVehicles.length === 0 &&
    duplicateCountMismatches.length === 0 &&
    fieldMismatches.length === 0 &&
    yardOutcomeMismatches.length === 0 &&
    missingRej.length === 0 &&
    extraRej.length === 0 &&
    Object.keys(countDiffs).length === 0;

  return {
    source: input.source,
    day: input.day,
    runId: input.runId,
    exactMatch,
    diff: {
      missingVehicles,
      extraVehicles,
      duplicateCountMismatches,
      fieldMismatches,
      yardOutcomeMismatches,
      rejectedVinDiffs: { missing: missingRej, extra: extraRej },
      countDiffs,
    },
    legacyCounts: input.legacy.counts,
    engineCounts: input.engine.counts,
  };
}
