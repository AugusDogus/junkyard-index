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
import {
  CensusVehicle,
  type IngestionDay,
  type IngestionSource,
  type JsonValue,
  type KeptYardReason,
  type SourceDefinition,
  type TransportKind,
  type YardOutcome,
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
  readonly maxTransientAdvances?: number | undefined;
  readonly wrapFetch?: ((baseFetch: FetchLike) => FetchLike) | undefined;
  readonly onBeforeChunk?: ((chunkIdx: number, clockMs: number) => number) | undefined;
  readonly cursorWarnBytes?: number | undefined;
  readonly cursorSoftLimitBytes?: number | undefined;
}

export interface ReplayResult {
  readonly chunksExecuted: number;
  readonly totalRestartsFromExpiry: number;
  readonly cachedEmptyRetries: number;
  readonly cachedEmptyPreserved: number;
  readonly cursorExceededSoftLimit: boolean;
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

    if (queue === undefined) queues.set(key, [entry]);
    else queue.push(entry);
  }

  return async (input, init) => {
    onServe();
    const url = input instanceof URL ? input.href : input;
    const method = (init?.method ?? "GET").toUpperCase();
    const bodyText = init?.body !== undefined && init.body !== null ? String(init.body) : "";
    const next = queues.get(exactRequestKey(method, url, bodyText))?.shift();

    if (next === undefined) {
      throw new Error(`Strict replay miss: no remaining recorded response for ${method} ${url}.`);
    }

    const response = new Response(next.bodyText, {
      status: next.envelope.response.status,
      headers: new Headers(next.envelope.response.headers),
    });

    if (next.envelope.response.finalUrl !== url) {
      Object.defineProperty(response, "url", { value: next.envelope.response.finalUrl });
    }

    return response;
  };
}

function readAllParts<TRef, TItem>(
  refs: readonly TRef[],
  read: (ref: TRef) => Effect.Effect<readonly TItem[], PartStoreError>,
): Effect.Effect<readonly TItem[], PartStoreError> {
  return Effect.gen(function* () {
    const out: TItem[] = [];

    for (const ref of refs) {
      for (const item of yield* read(ref)) out.push(item);
    }

    return out;
  });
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

    const realHttpAdapter = createHttpTransportAdapter(
      input.wrapFetch !== undefined ? input.wrapFetch(baseFetch) : baseFetch,
    );

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([
        ["http", realHttpAdapter],
        ["proxy", { ...realHttpAdapter, kind: "proxy", name: "replay-proxy" }],
        ["browser", { ...realHttpAdapter, kind: "browser", name: "replay-browser" }],
      ]),
    };

    let cursor: EngineCursorEnvelope | null = null;
    const warnings: string[] = [];
    const rejectedDetails: RejectedVehicleDiagnostic[] = [];
    const maxChunks = input.maxChunks ?? 200;
    const maxTransientAdvances = input.maxTransientAdvances ?? 4;
    let transientAdvances = 0;
    let finalOutcome: ChunkRunOutcome | null = null;

    const stats = {
      chunksExecuted: 0,
      totalRestartsFromExpiry: 0,
      cachedEmptyRetries: 0,
      cachedEmptyPreserved: 0,
      cursorExceededSoftLimit: false,
      deferCount: 0,
      retryLaterCount: 0,
    };

    while (stats.chunksExecuted < maxChunks) {
      if (input.onBeforeChunk !== undefined) {
        clockMs = input.onBeforeChunk(stats.chunksExecuted, clockMs);
      }

      const outcome: ChunkRunOutcome = yield* runEngineChunk({
        definition: input.definition,
        day: input.recording.day,
        runId: input.recording.runId,
        cursor: cursor === null ? null : structuredClone(cursor),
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

      stats.chunksExecuted += 1;

      if (outcome.diagnostics.restartedFromExpiry) stats.totalRestartsFromExpiry += 1;
      stats.cachedEmptyRetries += outcome.diagnostics.cachedEmptyRetries;
      stats.cachedEmptyPreserved += outcome.diagnostics.cachedEmptyPreserved;

      if (outcome.diagnostics.cursorExceededSoftLimit) stats.cursorExceededSoftLimit = true;

      for (const detail of outcome.diagnostics.rejectedDetails) rejectedDetails.push(detail);

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Defer")(outcome) || ChunkRunOutcome.$is("RetryLater")(outcome)) {
        const waitMs = ChunkRunOutcome.$is("Defer")(outcome)
          ? ((stats.deferCount += 1), outcome.deferMs)
          : ((stats.retryLaterCount += 1), outcome.retryAfterMs);

        if (transientAdvances < maxTransientAdvances) {
          transientAdvances += 1;
          clockMs += waitMs;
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
        reason: `Replay exceeded maxChunks (${maxChunks}).`,
        outcomes: [],
        diagnostics: {
          warnings,
          restartedFromExpiry: stats.totalRestartsFromExpiry > 0,
          cachedEmptyRetries: stats.cachedEmptyRetries,
          cachedEmptyPreserved: stats.cachedEmptyPreserved,
          rejectedDetails,
          cursorExceededSoftLimit: stats.cursorExceededSoftLimit,
          pagesExecutedThisChunk: 0,
          waitingForVinCount: 0,
          enrichmentOnlyDroppedCount: 0,
          confirmedFromPriorRoster: 0,
          conflictCount: 0,
        },
      });
    }

    const vehicles = ChunkRunOutcome.$is("Complete")(finalOutcome)
      ? yield* readAllParts(finalOutcome.vehicleParts, (r) =>
          EngineProgress.readVehiclePart(partStore, r),
        )
      : [];

    const receipts = ChunkRunOutcome.$is("Complete")(finalOutcome)
      ? yield* readAllParts(finalOutcome.receiptParts, (r) =>
          EngineProgress.readReceiptPart(partStore, r),
        )
      : [];

    const observedVins = ChunkRunOutcome.$is("Complete")(finalOutcome)
      ? yield* readAllParts(finalOutcome.observedVinParts, (r) =>
          EngineProgress.readObservedVinPart(partStore, r),
        )
      : [];

    return {
      ...stats,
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

// SAFETY: `CensusVehicle.fields` keys are the exact `keyof CensusVehicle` union.
const VEHICLE_PARITY_FIELDS = Object.keys(CensusVehicle.fields) as readonly (keyof CensusVehicle)[];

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

  return `AcceptedYard:kept=[${[...(summary.keptVehicleVins ?? [])].sort().join(",")}]`;
}

function groupByYardVin(vehicles: readonly CensusVehicle[]): Map<string, CensusVehicle[]> {
  const lists = new Map<string, CensusVehicle[]>();

  for (const v of vehicles) {
    const key = `${v.locationCode}::${v.vin}`;
    const list = lists.get(key);

    if (list === undefined) lists.set(key, [v]);
    else list.push(v);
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
  const duplicateCountMismatches: ParityDiff["duplicateCountMismatches"][number][] = [];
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

  const yardOutcomeMismatches: ParityDiff["yardOutcomeMismatches"][number][] = [];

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

  for (const f of ["raw", "accepted", "rejected", "duplicates"] as const) {
    if (input.legacy.counts[f] !== input.engine.counts[f]) {
      countDiffs[f] = { legacy: input.legacy.counts[f], engine: input.engine.counts[f] };
    }
  }

  const diff: ParityDiff = {
    missingVehicles,
    extraVehicles,
    duplicateCountMismatches,
    fieldMismatches,
    yardOutcomeMismatches,
    rejectedVinDiffs: { missing: missingRej, extra: extraRej },
    countDiffs,
  };

  return {
    source: input.source,
    day: input.day,
    runId: input.runId,
    exactMatch:
      missingVehicles.length === 0 &&
      extraVehicles.length === 0 &&
      duplicateCountMismatches.length === 0 &&
      fieldMismatches.length === 0 &&
      yardOutcomeMismatches.length === 0 &&
      missingRej.length === 0 &&
      extraRej.length === 0 &&
      Object.keys(countDiffs).length === 0,
    diff,
    legacyCounts: input.legacy.counts,
    engineCounts: input.engine.counts,
  };
}
