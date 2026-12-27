import { Data, Effect } from "effect";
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
  SourceDefinition,
  TransportKind,
  YardOutcome,
} from "./public.ts";
import { ChunkRunOutcome, runEngineChunk, type PriorRunSnapshot } from "./runner.ts";
import {
  TransportFailure,
  type TransportAdapter,
  type TransportRawResponse,
  type TransportRegistry,
} from "./transport.ts";

// ============================================================================
// 1. Recorded Page Envelopes & Deterministic Fault Injection Scenarios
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

export type FaultScenario = Data.TaggedEnum<{
  readonly Timeout: {
    readonly atPageSeq: number;
    readonly repeatCount?: number | undefined;
  };
  readonly HttpStatus: {
    readonly atPageSeq: number;
    readonly status: 403 | 429 | 500 | 502 | 503 | 504;
    readonly retryAfter?: string | undefined;
    readonly repeatCount?: number | undefined;
  };
  readonly TruncatedBody: {
    readonly atPageSeq: number;
    readonly truncateAtBytes: number;
  };
  readonly ExpiredProgress: {
    readonly afterPageSeq: number;
    readonly advanceClockMs: number;
    readonly secondExpiryAfterPageSeq?: number | undefined;
  };
  readonly FreshContainerEveryPage: {};
  readonly ChangedSecondRead: {
    readonly yardCode: string;
    readonly transformBody: (bodyText: string, url: string) => string;
  };
  readonly CachedEmptyPage: {
    readonly atPageSeq: number;
    readonly cfCacheStatus: string | null;
    readonly ageSeconds: number | null;
    readonly emptyBody: string;
    readonly persistOnUncachedRetry?: boolean | undefined;
  };
  readonly YardDropToZero: {
    readonly yardCode: string;
    readonly emptyBody: string;
  };
}>;

export const FaultScenario = Data.taggedEnum<FaultScenario>();

// ============================================================================
// 2. Offline Replay Transport & Runner
// ============================================================================

export interface ReplayInput<TRow, TState extends JsonValue | undefined> {
  readonly definition: SourceDefinition<TRow, TState>;
  readonly recording: RecordedRun;
  readonly faults?: readonly FaultScenario[] | undefined;
  readonly priorState?: PriorRunSnapshot | undefined;
  readonly baseTimeMs?: number | undefined;
  readonly maxChunks?: number | undefined;
  readonly cursorWarnBytes?: number | undefined;
  readonly cursorSoftLimitBytes?: number | undefined;
}

export interface ReplayResult {
  readonly chunksExecuted: number;
  readonly totalRestartsFromExpiry: number;
  readonly cachedEmptyRetries: number;
  readonly cachedEmptyPreserved: number;
  readonly cursorSpilledToR2: boolean;
  readonly finalOutcome: ChunkRunOutcome;
  readonly vehicles: readonly StagedVehicleEntry[];
  readonly receipts: readonly CompletedPageReceipt[];
  readonly observedVins: readonly ObservedVinEntry[];
  readonly warnings: readonly string[];
  readonly partStore: InMemoryPartStore;
  readonly requestsServed: number;
}

function makeRequestKey(method: string, url: string, body: string | undefined): string {
  return `${method.toUpperCase()}::${url}::${body ?? ""}`;
}

export function replayRecordedRun<TRow, TState extends JsonValue | undefined>(
  input: ReplayInput<TRow, TState>,
): Effect.Effect<ReplayResult, LimitOverrideError | PartStoreError> {
  return Effect.gen(function* () {
    const faults = input.faults ?? [];
    const partStore = createInMemoryPartStore();
    let clockMs = input.baseTimeMs ?? Date.parse(`${input.recording.day}T06:00:00.000Z`);

    const freshContainerEveryPage = faults.some((fault) =>
      FaultScenario.$is("FreshContainerEveryPage")(fault),
    );

    const expiryFault = faults.find((fault) => FaultScenario.$is("ExpiredProgress")(fault));

    // Index recorded pages by request key (and fallback by URL)
    const queuesByExactKey = new Map<string, RecordedPageEntry[]>();
    const byUrl = new Map<string, RecordedPageEntry[]>();

    for (const entry of input.recording.pages) {
      const exactKey = makeRequestKey(
        entry.envelope.request.method,
        entry.envelope.request.url,
        entry.envelope.request.bodyPreview ?? undefined,
      );

      const exactList = queuesByExactKey.get(exactKey);

      if (exactList === undefined) {
        queuesByExactKey.set(exactKey, [entry]);
      } else {
        exactList.push(entry);
      }

      const urlList = byUrl.get(entry.envelope.request.url);

      if (urlList === undefined) {
        byUrl.set(entry.envelope.request.url, [entry]);
      } else {
        urlList.push(entry);
      }
    }

    const requestCursorByKey = new Map<string, number>();
    const faultFireCounts = new Map<number, number>();
    let pageSeqCounter = 0;
    let lastFailedKey: string | null = null;
    let lastFailedSeq = 0;
    let firstExpiryFired = false;
    let secondExpiryFired = false;
    let requestsServed = 0;

    const lookupRecordedEntry = (
      method: string,
      url: string,
      body: string | undefined,
    ): RecordedPageEntry | undefined => {
      const exactKey = makeRequestKey(method, url, body);
      const list = queuesByExactKey.get(exactKey) ?? byUrl.get(url);

      if (list === undefined || list.length === 0) return undefined;

      const idx = requestCursorByKey.get(exactKey) ?? 0;
      const entry = list[Math.min(idx, list.length - 1)];
      requestCursorByKey.set(exactKey, idx + 1);

      return entry;
    };

    const createAdapter = (kind: TransportKind): TransportAdapter => ({
      kind,
      name: `replay-${kind}`,
      send(request) {
        return Effect.gen(function* () {
          const reqKey = makeRequestKey(request.method, request.url, request.body);
          const isUncachedRetry = request.headers["cache-control"] === "no-cache";
          const isSameFailedRetry = lastFailedKey !== null && lastFailedKey === reqKey;

          const currentSeq = isUncachedRetry
            ? Math.max(0, pageSeqCounter - 1)
            : isSameFailedRetry
              ? lastFailedSeq
              : pageSeqCounter++;

          requestsServed += 1;

          // Check expiry clock advance trigger
          if (expiryFault !== undefined && FaultScenario.$is("ExpiredProgress")(expiryFault)) {
            if (!firstExpiryFired && currentSeq >= expiryFault.afterPageSeq) {
              firstExpiryFired = true;
              clockMs += expiryFault.advanceClockMs;
            } else if (
              firstExpiryFired &&
              !secondExpiryFired &&
              expiryFault.secondExpiryAfterPageSeq !== undefined &&
              currentSeq >= expiryFault.secondExpiryAfterPageSeq
            ) {
              secondExpiryFired = true;
              clockMs += expiryFault.advanceClockMs;
            }
          }

          // Check deterministic faults at currentSeq
          for (let i = 0; i < faults.length; i += 1) {
            const fault = faults[i];

            if (fault === undefined) continue;

            if (FaultScenario.$is("Timeout")(fault) && fault.atPageSeq === currentSeq) {
              const fired = faultFireCounts.get(i) ?? 0;
              const limit = fault.repeatCount ?? 10;

              if (fired < limit) {
                faultFireCounts.set(i, fired + 1);
                lastFailedKey = reqKey;
                lastFailedSeq = currentSeq;

                return yield* Effect.fail(
                  TransportFailure.Timeout({
                    timeoutMs: request.timeoutMs,
                    url: request.url,
                    detail: `Injected timeout at pageSeq ${currentSeq}.`,
                  }),
                );
              }
            }

            if (FaultScenario.$is("HttpStatus")(fault) && fault.atPageSeq === currentSeq) {
              const fired = faultFireCounts.get(i) ?? 0;
              const limit = fault.repeatCount ?? 10;

              if (fired < limit) {
                faultFireCounts.set(i, fired + 1);
                lastFailedKey = reqKey;
                lastFailedSeq = currentSeq;
                const headerEntries: [string, string][] = [];

                if (fault.retryAfter !== undefined) {
                  headerEntries.push(["retry-after", fault.retryAfter]);
                }

                const raw: TransportRawResponse = {
                  status: fault.status,
                  finalUrl: request.url,
                  headers: Object.fromEntries(headerEntries),
                  body: "",
                  bytes: 0,
                };

                return raw;
              }
            }

            if (FaultScenario.$is("TruncatedBody")(fault) && fault.atPageSeq === currentSeq) {
              const recorded = lookupRecordedEntry(request.method, request.url, request.body);
              const truncatedBody = (recorded?.bodyText ?? "").slice(0, fault.truncateAtBytes);

              const raw: TransportRawResponse = {
                status: 200,
                finalUrl: request.url,
                headers: recorded?.envelope.response.headers ?? { "content-type": "text/html" },
                body: truncatedBody,
                bytes: Buffer.byteLength(truncatedBody, "utf8"),
                truncated: true,
              };

              return raw;
            }

            if (FaultScenario.$is("CachedEmptyPage")(fault) && fault.atPageSeq === currentSeq) {
              if (!isUncachedRetry || fault.persistOnUncachedRetry === true) {
                const headerEntries: [string, string][] = [["content-type", "text/html"]];

                if (fault.cfCacheStatus !== null) {
                  headerEntries.push(["cf-cache-status", fault.cfCacheStatus]);
                }

                if (fault.ageSeconds !== null) {
                  headerEntries.push(["age", String(fault.ageSeconds)]);
                }

                const raw: TransportRawResponse = {
                  status: 200,
                  finalUrl: request.url,
                  headers: Object.fromEntries(headerEntries),
                  body: fault.emptyBody,
                  bytes: Buffer.byteLength(fault.emptyBody, "utf8"),
                };

                return raw;
              }
            }
          }

          lastFailedKey = null;

          const recorded = lookupRecordedEntry(request.method, request.url, request.body);

          if (recorded === undefined) {
            return yield* Effect.fail(
              TransportFailure.NetworkError({
                url: request.url,
                detail: `No recorded page found for ${request.method} ${request.url}.`,
              }),
            );
          }

          let bodyText = recorded.bodyText;

          // Apply yard drop to zero fault
          const dropZeroFault = faults.find(
            (fault) =>
              FaultScenario.$is("YardDropToZero")(fault) && request.yardCode === fault.yardCode,
          );

          if (dropZeroFault !== undefined && FaultScenario.$is("YardDropToZero")(dropZeroFault)) {
            bodyText = dropZeroFault.emptyBody;
          }

          // Apply ChangedSecondRead fault when the same URL is read a second time (closing pass)
          const readCount = requestCursorByKey.get(
            makeRequestKey(request.method, request.url, request.body),
          );

          if (readCount !== undefined && readCount >= 2) {
            const secondReadFault = faults.find(
              (fault) =>
                FaultScenario.$is("ChangedSecondRead")(fault) &&
                request.yardCode === fault.yardCode,
            );

            if (
              secondReadFault !== undefined &&
              FaultScenario.$is("ChangedSecondRead")(secondReadFault)
            ) {
              bodyText = secondReadFault.transformBody(bodyText, request.url);
            }
          }

          const rawBytes = Buffer.byteLength(bodyText, "utf8");

          const body: string | ReadableStream<Uint8Array> =
            request.bodyMode === "stream"
              ? new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode(bodyText));
                    controller.close();
                  },
                })
              : bodyText;

          const raw: TransportRawResponse = {
            status: recorded.envelope.response.status,
            finalUrl: recorded.envelope.response.finalUrl,
            headers: recorded.envelope.response.headers,
            body,
            bytes: rawBytes,
            truncated: recorded.envelope.response.truncated,
          };

          return raw;
        });
      },
    });

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([
        ["http", createAdapter("http")],
        ["proxy", createAdapter("proxy")],
        ["browser", createAdapter("browser")],
      ]),
    };

    const effectiveDefinition: SourceDefinition<TRow, TState> = freshContainerEveryPage
      ? {
          ...input.definition,
          site: {
            ...input.definition.site,
            limits: {
              ...input.definition.site.limits,
              maxPagesPerChunk: {
                value: 1,
                reason: "FreshContainerEveryPage replay fault forces container restart each page.",
              },
            },
          },
        }
      : input.definition;

    let cursor: EngineCursorEnvelope | null = null;
    let chunksExecuted = 0;
    let totalRestartsFromExpiry = 0;
    let cachedEmptyRetries = 0;
    let cachedEmptyPreserved = 0;
    let cursorSpilledToR2 = false;
    const warnings: string[] = [];
    const maxChunks = input.maxChunks ?? 200;

    let finalOutcome: ChunkRunOutcome | null = null;

    while (chunksExecuted < maxChunks) {
      // Simulate fresh container boundary by deep-cloning the cursor envelope across chunks.
      const serializedCursor: EngineCursorEnvelope | null =
        cursor === null ? null : structuredClone(cursor);

      const outcome: ChunkRunOutcome = yield* runEngineChunk({
        definition: effectiveDefinition,
        day: input.recording.day,
        runId: input.recording.runId,
        cursor: serializedCursor,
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

      if (outcome.diagnostics.restartedFromExpiry) {
        totalRestartsFromExpiry += 1;
      }

      cachedEmptyRetries += outcome.diagnostics.cachedEmptyRetries;
      cachedEmptyPreserved += outcome.diagnostics.cachedEmptyPreserved;

      if (outcome.diagnostics.cursorSpilledToR2) {
        cursorSpilledToR2 = true;
      }

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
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
          rejectedDetails: [],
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
        const part = yield* EngineProgress.readVehiclePart(partStore, ref);

        for (const entry of part) vehicles.push(entry);
      }

      for (const ref of finalOutcome.receiptParts) {
        const part = yield* EngineProgress.readReceiptPart(partStore, ref);

        for (const entry of part) receipts.push(entry);
      }

      for (const ref of finalOutcome.observedVinParts) {
        const part = yield* EngineProgress.readObservedVinPart(partStore, ref);

        for (const entry of part) observedVins.push(entry);
      }
    }

    return {
      chunksExecuted,
      totalRestartsFromExpiry,
      cachedEmptyRetries,
      cachedEmptyPreserved,
      cursorSpilledToR2,
      finalOutcome,
      vehicles,
      receipts,
      observedVins,
      warnings,
      partStore,
      requestsServed,
    };
  });
}

// ============================================================================
// 3. Offline Parity Comparison (Legacy vs Unified Engine)
// ============================================================================

export type CensusFieldValue = string | number | null | undefined;

export interface ParityFieldMismatch {
  readonly vin: string;
  readonly field: keyof CensusVehicle;
  readonly legacyValue: CensusFieldValue;
  readonly engineValue: CensusFieldValue;
}

export interface ParityYardOutcomeMismatch {
  readonly code: string;
  readonly legacyStatus: YardOutcome["_tag"];
  readonly engineStatus: YardOutcome["_tag"];
}

export interface ParityDiff {
  readonly missingVehicles: readonly { readonly vin: string; readonly yardCode: string }[];
  readonly extraVehicles: readonly { readonly vin: string; readonly yardCode: string }[];
  readonly fieldMismatches: readonly ParityFieldMismatch[];
  readonly yardOutcomeMismatches: readonly ParityYardOutcomeMismatch[];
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

export interface ParityRunSnapshot {
  readonly vehicles: readonly CensusVehicle[];
  readonly yardStatuses: ReadonlyMap<string, YardOutcome["_tag"]>;
  readonly counts: EngineCounts;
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

export function yardStatusesFromOutcomes(
  outcomes: readonly YardOutcome[],
): ReadonlyMap<string, YardOutcome["_tag"]> {
  const map = new Map<string, YardOutcome["_tag"]>();

  for (const outcome of outcomes) {
    VerifiedYardOutcomes.$match(outcome, {
      AcceptedYard: ({ yard }) => {
        map.set(yard.code, "AcceptedYard");
      },
      KeptYard: ({ code }) => {
        map.set(code, "KeptYard");
      },
      ConfirmedClosedYard: ({ code }) => {
        map.set(code, "ConfirmedClosedYard");
      },
    });
  }

  return map;
}

export function compareParity(input: {
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly legacy: ParityRunSnapshot;
  readonly engine: ParityRunSnapshot;
}): ParityReport {
  const legacyByKey = new Map<string, CensusVehicle>();

  for (const vehicle of input.legacy.vehicles) {
    legacyByKey.set(`${vehicle.locationCode}::${vehicle.vin}`, vehicle);
  }

  const engineByKey = new Map<string, CensusVehicle>();

  for (const vehicle of input.engine.vehicles) {
    engineByKey.set(`${vehicle.locationCode}::${vehicle.vin}`, vehicle);
  }

  const missingVehicles: { readonly vin: string; readonly yardCode: string }[] = [];
  const extraVehicles: { readonly vin: string; readonly yardCode: string }[] = [];
  const fieldMismatches: ParityFieldMismatch[] = [];

  for (const [key, legacyVehicle] of legacyByKey) {
    const engineVehicle = engineByKey.get(key);

    if (engineVehicle === undefined) {
      missingVehicles.push({ vin: legacyVehicle.vin, yardCode: legacyVehicle.locationCode });
      continue;
    }

    for (const field of VEHICLE_PARITY_FIELDS) {
      const legacyValue: CensusFieldValue = legacyVehicle[field];
      const engineValue: CensusFieldValue = engineVehicle[field];

      if (legacyValue !== engineValue) {
        fieldMismatches.push({
          vin: legacyVehicle.vin,
          field,
          legacyValue,
          engineValue,
        });
      }
    }
  }

  for (const [key, engineVehicle] of engineByKey) {
    if (!legacyByKey.has(key)) {
      extraVehicles.push({ vin: engineVehicle.vin, yardCode: engineVehicle.locationCode });
    }
  }

  const allYardCodes = new Set([
    ...input.legacy.yardStatuses.keys(),
    ...input.engine.yardStatuses.keys(),
  ]);

  const yardOutcomeMismatches: ParityYardOutcomeMismatch[] = [];

  for (const code of allYardCodes) {
    const legacyStatus = input.legacy.yardStatuses.get(code) ?? "KeptYard";
    const engineStatus = input.engine.yardStatuses.get(code) ?? "KeptYard";

    if (legacyStatus !== engineStatus) {
      yardOutcomeMismatches.push({ code, legacyStatus, engineStatus });
    }
  }

  const countDiffs: Record<string, { readonly legacy: number; readonly engine: number }> = {};

  const countFields: readonly (keyof EngineCounts)[] = [
    "raw",
    "accepted",
    "rejected",
    "duplicates",
  ];

  for (const field of countFields) {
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
    fieldMismatches.length === 0 &&
    yardOutcomeMismatches.length === 0 &&
    Object.keys(countDiffs).length === 0;

  return {
    source: input.source,
    day: input.day,
    runId: input.runId,
    exactMatch,
    diff: {
      missingVehicles,
      extraVehicles,
      fieldMismatches,
      yardOutcomeMismatches,
      countDiffs,
    },
    legacyCounts: input.legacy.counts,
    engineCounts: input.engine.counts,
  };
}
