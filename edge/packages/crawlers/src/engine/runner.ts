import { createHash } from "node:crypto";
import { Data, Effect, Result } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { ENGINE_LIMITS, EngineLimits, type LimitOverrideError } from "./limits.ts";
import {
  EngineProgress,
  type CompletedPageReceipt,
  type EngineCounts,
  type EngineCursorEnvelope,
  type EnginePartStore,
  type EngineProgressV1,
  type ObservedVinEntry,
  type ObservedVinPartRef,
  type PartStoreError,
  type ReceiptPartRef,
  type RunKeyScope,
  type StagedVehicleEntry,
  type TransportBlockedYard,
  type VehiclePartRef,
  type YardProgressStats,
} from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  PageBody,
  SecondReadPassedVerdict,
  VehicleResult,
  type CarryFingerprint,
  type CensusVehicle,
  type IngestionDay,
  type JsonRecord,
  type JsonValue,
  type KeptConflictSummary,
  type KeptYardReason,
  type PageRequest,
  type PreservedPriorVehicle,
  type PreservedSliceSummary,
  type RosterEnrichmentDiscrepancy,
  type SourceDefinition,
  type UnreadableSlice,
  type YardDefinition,
  type YardGuardFailure,
  type YardOutcome,
} from "./public.ts";
import {
  SecondRead,
  SecondReadComparisonResult,
  SecondReadMode,
  toComparableVehicleView,
} from "./second-read.ts";
import {
  EngineTransport,
  TransportFailure,
  computeDeferredCooldownMs,
  createChunkTransportSession,
  type TransportRegistry,
} from "./transport.ts";

// ============================================================================
// 1. Runner Inputs, Diagnostics, and ChunkRunOutcome ADT
// ============================================================================

export interface PriorRunSnapshot {
  readonly priorCountsByYard: ReadonlyMap<string, number>;
  /** Keyed by `${yardCode}::${sliceKey}` for #1264 partial unreadable-slice preservation. */
  readonly priorVehiclesByYardSlice?: ReadonlyMap<string, readonly CensusVehicle[]> | undefined;
  /** Prior inventory per yard with each vehicle's own `lastSeenAt` for two-list disagreement keeping. */
  readonly priorVehiclesByYard?: ReadonlyMap<string, readonly PreservedPriorVehicle[]> | undefined;
  /** Prior drop-guard flagged UTC days per yard code (within 7-day window). */
  readonly dropGuardHistoryByYard?: ReadonlyMap<string, readonly IngestionDay[]> | undefined;
  /** Optional R2 key pointing to previous accepted run's carry baseline. */
  readonly previousBaselineKey?: string | undefined;
}

export interface RejectedVehicleDiagnostic {
  readonly yardCode: string;
  readonly reason: string;
  readonly vin: string | null;
}

export interface EngineDiagnostics {
  readonly warnings: readonly string[];
  readonly restartedFromExpiry: boolean;
  readonly cachedEmptyRetries: number;
  readonly cachedEmptyPreserved: number;
  readonly rejectedDetails: readonly RejectedVehicleDiagnostic[];
  readonly cursorSpilledToR2: boolean;
  readonly pagesExecutedThisChunk: number;
  /** Cars on the yard's authoritative list that are new and still waiting for an enrichment VIN. */
  readonly waitingForVinCount: number;
  /** Cars present only in the enrichment API (dropped from yard's list; go missing via 72h rule). */
  readonly enrichmentOnlyDroppedCount: number;
  /** Prior inventory cars confirmed on the yard's list by stock + matching YMM (seen today). */
  readonly confirmedFromPriorRoster: number;
  /** Conflicting cars kept with their own prior `last_seen_at`. */
  readonly conflictCount: number;
}

export type ChunkRunOutcome = Data.TaggedEnum<{
  readonly Continue: {
    readonly cursor: EngineCursorEnvelope;
    readonly diagnostics: EngineDiagnostics;
  };
  readonly Defer: {
    readonly cursor: EngineCursorEnvelope;
    readonly deferMs: number;
    readonly reason: string;
    readonly diagnostics: EngineDiagnostics;
  };
  /**
   * Transient hold: retry later the same day (up to normal max attempts),
   * never a terminal validation rejection. Used when all yards are `KeptYard`
   * due to transient second-read drift or transport block.
   */
  readonly RetryLater: {
    readonly cursor: EngineCursorEnvelope;
    readonly retryAfterMs: number;
    readonly reason: string;
    readonly outcomes: readonly YardOutcome[];
    readonly diagnostics: EngineDiagnostics;
  };
  readonly Complete: {
    readonly cursor: EngineCursorEnvelope;
    readonly outcomes: readonly YardOutcome[];
    readonly vehicleParts: readonly VehiclePartRef[];
    readonly observedVinParts: readonly ObservedVinPartRef[];
    readonly receiptParts: readonly ReceiptPartRef[];
    readonly baselineKey: string | null;
    readonly counts: EngineCounts;
    readonly diagnostics: EngineDiagnostics;
  };
  readonly Failed: {
    readonly cursor: EngineCursorEnvelope | null;
    readonly reason: string;
    readonly outcomes: readonly YardOutcome[];
    readonly diagnostics: EngineDiagnostics;
  };
}>;

export const ChunkRunOutcome = Data.taggedEnum<ChunkRunOutcome>();

export interface RunEngineChunkInput<TRow, TState extends JsonValue | undefined> {
  readonly definition: SourceDefinition<TRow, TState>;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly cursor: EngineCursorEnvelope | null;
  readonly partStore: EnginePartStore;
  readonly transports: TransportRegistry;
  readonly priorState?: PriorRunSnapshot | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Effect.Effect<void>) | undefined;
  readonly onWarning?: ((warning: string) => void) | undefined;
  readonly cursorWarnBytes?: number | undefined;
  readonly cursorSoftLimitBytes?: number | undefined;
}

// ============================================================================
// 2. Helper Functions (Drop Guard, Slices, Closing Pairing, Transient Check)
// ============================================================================

const CLOSING_KEY_PREFIX = "closing::";

function isClosingKey(key: string): boolean {
  return key.startsWith(CLOSING_KEY_PREFIX);
}

const EMPTY_PAGE_LIST: readonly PageRequest[] = [];

function makeClosingPage(page: PageRequest): PageRequest {
  return {
    ...page,
    key: `${CLOSING_KEY_PREFIX}${page.key}`,
    kind: "closing-check",
  };
}

function requestSha256(page: PageRequest): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        key: page.key,
        method: page.method ?? "GET",
        url: page.url,
        body: page.body ?? null,
      }),
    )
    .digest("hex");
}

function utcDayNumber(day: IngestionDay): number {
  const parts = day.split("-");
  const year = Number(parts[0] ?? "1970");
  const month = Number(parts[1] ?? "1");
  const date = Number(parts[2] ?? "1");

  return Math.floor(Date.UTC(year, month - 1, date) / 86_400_000);
}

function mergeDropGuardDays(
  priorDays: readonly IngestionDay[],
  currentDay: IngestionDay,
): readonly IngestionDay[] {
  const currentNum = utcDayNumber(currentDay);
  const minWindowNum = currentNum - (ENGINE_LIMITS.dropGuardConfirmWindowDays - 1);
  const kept = new Set<IngestionDay>();

  for (const day of priorDays) {
    const num = utcDayNumber(day);

    if (num >= minWindowNum && num <= currentNum) {
      kept.add(day);
    }
  }

  kept.add(currentDay);

  return [...kept].sort();
}

function isTransientKeptReason(reason: KeptYardReason): boolean {
  return (
    reason === "second-read-drift" ||
    reason === "transport-blocked" ||
    reason === "unreadable-opening"
  );
}

function resolveAllYards<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
  discoveredYards: readonly YardDefinition[],
): readonly YardDefinition[] {
  if (definition.yards.kind === "static") {
    return definition.yards.yards;
  }

  return discoveredYards;
}

function resolveYardByCode(
  yards: readonly YardDefinition[],
  code: string,
): YardDefinition | undefined {
  return yards.find((yard) => yard.code === code);
}

function selectBookendPages(pages: readonly PageRequest[]): readonly PageRequest[] {
  const explicit = pages.filter(
    (page) => page.secondRead === "bookend" || page.secondRead === "required",
  );

  if (explicit.length > 0) return explicit;

  const eligible = pages.filter((page) => page.secondRead !== "skip");

  if (eligible.length <= 2) return eligible;

  const first = eligible[0];
  const last = eligible[eligible.length - 1];

  return first !== undefined && last !== undefined ? [first, last] : eligible;
}

function readAllVehiclesFromParts(
  store: EnginePartStore,
  parts: readonly VehiclePartRef[],
): Effect.Effect<readonly StagedVehicleEntry[], PartStoreError> {
  return Effect.gen(function* () {
    const all: StagedVehicleEntry[] = [];

    for (const ref of parts) {
      const entries = yield* EngineProgress.readVehiclePart(store, ref);

      for (const entry of entries) {
        all.push(entry);
      }
    }

    return all;
  });
}

function groupEntriesByYard(
  entries: readonly StagedVehicleEntry[],
): Map<string, StagedVehicleEntry[]> {
  const byYard = new Map<string, StagedVehicleEntry[]>();

  for (const entry of entries) {
    const code = entry.vehicle.locationCode;
    const list = byYard.get(code);

    if (list === undefined) {
      byYard.set(code, [entry]);
    } else {
      list.push(entry);
    }
  }

  return byYard;
}

function upsertYardStats(
  stats: YardProgressStats[],
  yardCode: string,
  delta: {
    readonly listingPages?: number | undefined;
    readonly observedRows?: number | undefined;
    readonly claimedTotal?: number | undefined;
    readonly truncated?: boolean | undefined;
  },
): void {
  const idx = stats.findIndex((entry) => entry.yardCode === yardCode);

  if (idx === -1) {
    stats.push({
      yardCode,
      listingPages: delta.listingPages ?? 0,
      observedRows: delta.observedRows ?? 0,
      claimedTotal: delta.claimedTotal ?? null,
      truncated: delta.truncated === true,
    });

    return;
  }

  const existing = stats[idx];

  if (existing === undefined) return;

  stats[idx] = {
    yardCode,
    listingPages: existing.listingPages + (delta.listingPages ?? 0),
    observedRows: existing.observedRows + (delta.observedRows ?? 0),
    claimedTotal: delta.claimedTotal ?? existing.claimedTotal,
    truncated: existing.truncated || delta.truncated === true,
  };
}

// ============================================================================
// 3. Unified Engine Chunk Runner
// ============================================================================

export function runEngineChunk<TRow, TState extends JsonValue | undefined>(
  input: RunEngineChunkInput<TRow, TState>,
): Effect.Effect<ChunkRunOutcome, LimitOverrideError | PartStoreError> {
  return Effect.gen(function* () {
    const now = input.now ?? (() => Date.now());
    const sleep = input.sleep ?? ((ms: number) => Effect.sleep(ms));

    const limits = yield* EngineLimits.resolve(
      input.definition.site.limits,
      input.definition.site.sharedOriginGroup,
    );

    const scope: RunKeyScope = {
      source: input.definition.source,
      day: input.day,
      runId: input.runId,
    };

    const warnings: string[] = [];

    const emitWarning = (warning: string) => {
      warnings.push(warning);
      input.onWarning?.(warning);
    };

    const rejectedDetails: RejectedVehicleDiagnostic[] = [];
    let restartedFromExpiry = false;
    let cachedEmptyRetries = 0;
    let cachedEmptyPreserved = 0;
    let pagesExecutedThisChunk = 0;
    let cursorSpilledToR2 = false;
    let totalWaitingForVinCount = 0;
    let totalEnrichmentOnlyDroppedCount = 0;
    let totalConfirmedFromPriorRoster = 0;
    let totalConflictCount = 0;

    const buildFreshProgress = (restartsThisAttempt: number): EngineProgressV1<TState> => {
      const started = input.definition.start();
      const startTime = now();

      return {
        version: 1,
        source: input.definition.source,
        day: input.day,
        runId: input.runId,
        startedAt: startTime,
        lifetimeExpiresAt: startTime + limits.censusLifetimeMs,
        restartsThisAttempt,
        phase: "opening",
        waiting: [...started.pages],
        doneKeys: [],
        closingCandidates: [],
        counts: EngineProgress.emptyCounts(),
        yardStats: [],
        unreadableSlices: [],
        enrichmentDiscrepancies: [],
        guardFailures: [],
        transportBlockedYards: [],
        discoveredYards: [],
        vehicleParts: [],
        closingVehicleParts: [],
        observedVinParts: [],
        receiptParts: [],
        carryFingerprints: [],
        previousBaselineKey: input.priorState?.previousBaselineKey,
        sourceState: started.initialState,
      };
    };

    const buildDiagnostics = (): EngineDiagnostics => ({
      warnings,
      restartedFromExpiry,
      cachedEmptyRetries,
      cachedEmptyPreserved,
      rejectedDetails,
      cursorSpilledToR2,
      pagesExecutedThisChunk,
      waitingForVinCount: totalWaitingForVinCount,
      enrichmentOnlyDroppedCount: totalEnrichmentOnlyDroppedCount,
      confirmedFromPriorRoster: totalConfirmedFromPriorRoster,
      conflictCount: totalConflictCount,
    });

    const packProgress = (progress: EngineProgressV1<TState>) =>
      EngineProgress.packCursor(progress, input.partStore, {
        warnBytes: input.cursorWarnBytes,
        softLimitBytes: input.cursorSoftLimitBytes,
        onWarning: emitWarning,
      }).pipe(
        Effect.tap((packed) =>
          Effect.sync(() => {
            if (packed.spilledToR2) cursorSpilledToR2 = true;
          }),
        ),
      );

    // 1. Load existing cursor or initialize a fresh run.
    let progress: EngineProgressV1<TState>;

    if (input.cursor === null) {
      progress = buildFreshProgress(0);
    } else {
      const unpacked = yield* EngineProgress.unpackCursor(input.cursor, input.partStore);

      progress = {
        ...unpacked,
        // SAFETY: sourceState was serialized from this SourceDefinition's TState in an earlier chunk.
        sourceState: unpacked.sourceState as TState,
      };
    }

    // 2. Check census lifetime expiry (24h default; 72h URG override).
    // First expiry clears cleanly and restarts once in the same attempt;
    // a second expiry fails normally.
    const handleLifetimeCheck = (): "ok" | "restarted" | "expired-second" => {
      const currentTime = now();

      const expired = currentTime >= progress.lifetimeExpiresAt || currentTime < progress.startedAt;

      if (!expired) return "ok";

      if (progress.restartsThisAttempt < limits.maxInAttemptRestarts) {
        restartedFromExpiry = true;
        emitWarning(
          `Census lifetime expired for ${progress.source} (${progress.runId}); restarting cleanly from page 1 in the same attempt (restart ${progress.restartsThisAttempt + 1}/${limits.maxInAttemptRestarts}).`,
        );
        progress = buildFreshProgress(progress.restartsThisAttempt + 1);

        return "restarted";
      }

      return "expired-second";
    };

    const initialExpiryState = handleLifetimeCheck();

    if (initialExpiryState === "expired-second") {
      const packed = yield* packProgress(progress);

      return ChunkRunOutcome.Failed({
        cursor: packed.envelope,
        reason: `Census lifetime expired a second time in the same attempt for ${progress.source} (${progress.runId}) after ${progress.restartsThisAttempt} clean restart(s).`,
        outcomes: [],
        diagnostics: buildDiagnostics(),
      });
    }

    // 3. Load read-only previous carry baseline from R2 sidecar (never inline in cursor).
    const previousBaseline =
      progress.previousBaselineKey !== undefined
        ? yield* EngineProgress.loadCarryBaseline(input.partStore, progress.previousBaselineKey)
        : new Map<string, { readonly hash: string; readonly count: number }>();

    // Working mutable copies for this chunk (persisted back into progress before packing).
    const waiting: PageRequest[] = [...progress.waiting];
    const doneKeySet = new Set<string>(progress.doneKeys);
    const closingCandidates: PageRequest[] = [...progress.closingCandidates];
    const yardStats: YardProgressStats[] = [...progress.yardStats];
    const unreadableSlices: UnreadableSlice[] = [...progress.unreadableSlices];

    const enrichmentDiscrepancies: RosterEnrichmentDiscrepancy[] = [
      ...progress.enrichmentDiscrepancies,
    ];

    const guardFailures: YardGuardFailure[] = [...progress.guardFailures];
    const transportBlockedYards: TransportBlockedYard[] = [...progress.transportBlockedYards];
    const discoveredYards: YardDefinition[] = [...progress.discoveredYards];
    const vehicleParts: VehiclePartRef[] = [...progress.vehicleParts];
    const closingVehicleParts: VehiclePartRef[] = [...progress.closingVehicleParts];
    const observedVinParts: ObservedVinPartRef[] = [...progress.observedVinParts];
    const receiptParts: ReceiptPartRef[] = [...progress.receiptParts];
    const carryFingerprints: CarryFingerprint[] = [...progress.carryFingerprints];

    let phase = progress.phase;
    let sourceState = progress.sourceState;
    let counts: EngineCounts = { ...progress.counts };

    // Chunk-local staged buffers flushed straight to R2 parts (NEVER stored in cursor).
    const stagedOpeningVehicles: StagedVehicleEntry[] = [];
    const stagedClosingVehicles: StagedVehicleEntry[] = [];
    const stagedObservedVins: ObservedVinEntry[] = [];
    const stagedReceipts: CompletedPageReceipt[] = [];

    const seenOpeningVinsByYard = new Map<string, Set<string>>();

    // Restore dedupe keys from prior vehicle parts when resuming mid-run.
    if (vehicleParts.length > 0) {
      const existingOpening = yield* readAllVehiclesFromParts(input.partStore, vehicleParts);

      for (const entry of existingOpening) {
        let yardSet = seenOpeningVinsByYard.get(entry.vehicle.locationCode);

        if (yardSet === undefined) {
          yardSet = new Set<string>();
          seenOpeningVinsByYard.set(entry.vehicle.locationCode, yardSet);
        }

        yardSet.add(entry.vehicle.vin);
      }
    }

    const flushStagedBuffers = () =>
      Effect.gen(function* () {
        if (stagedOpeningVehicles.length > 0) {
          for (
            let offset = 0;
            offset < stagedOpeningVehicles.length;
            offset += ENGINE_LIMITS.maxVehiclesPerPart
          ) {
            const batch = stagedOpeningVehicles.slice(
              offset,
              offset + ENGINE_LIMITS.maxVehiclesPerPart,
            );

            const ref = yield* EngineProgress.writeVehiclePart(
              input.partStore,
              scope,
              vehicleParts.length,
              batch,
              "opening",
            );

            vehicleParts.push(ref);
          }

          stagedOpeningVehicles.length = 0;
        }

        if (stagedClosingVehicles.length > 0) {
          for (
            let offset = 0;
            offset < stagedClosingVehicles.length;
            offset += ENGINE_LIMITS.maxVehiclesPerPart
          ) {
            const batch = stagedClosingVehicles.slice(
              offset,
              offset + ENGINE_LIMITS.maxVehiclesPerPart,
            );

            const ref = yield* EngineProgress.writeVehiclePart(
              input.partStore,
              scope,
              closingVehicleParts.length,
              batch,
              "closing",
            );

            closingVehicleParts.push(ref);
          }

          stagedClosingVehicles.length = 0;
        }

        if (stagedObservedVins.length > 0) {
          const ref = yield* EngineProgress.writeObservedVinPart(
            input.partStore,
            scope,
            observedVinParts.length,
            stagedObservedVins,
          );

          observedVinParts.push(ref);
          stagedObservedVins.length = 0;
        }

        if (stagedReceipts.length > 0) {
          for (
            let offset = 0;
            offset < stagedReceipts.length;
            offset += ENGINE_LIMITS.maxReceiptsPerPart
          ) {
            const batch = stagedReceipts.slice(offset, offset + ENGINE_LIMITS.maxReceiptsPerPart);

            const ref = yield* EngineProgress.writeReceiptPart(
              input.partStore,
              scope,
              receiptParts.length,
              batch,
            );

            receiptParts.push(ref);
          }

          stagedReceipts.length = 0;
        }
      });

    const snapshotProgress = (): EngineProgressV1<TState> => ({
      version: 1,
      source: progress.source,
      day: progress.day,
      runId: progress.runId,
      startedAt: progress.startedAt,
      lifetimeExpiresAt: progress.lifetimeExpiresAt,
      restartsThisAttempt: progress.restartsThisAttempt,
      phase,
      waiting,
      doneKeys: [...doneKeySet],
      closingCandidates,
      counts,
      yardStats,
      unreadableSlices,
      enrichmentDiscrepancies,
      guardFailures,
      transportBlockedYards,
      discoveredYards,
      vehicleParts,
      closingVehicleParts,
      observedVinParts,
      receiptParts,
      carryFingerprints,
      previousBaselineKey: progress.previousBaselineKey,
      sourceState,
    });

    const markYardBlocked = (
      yardCode: string,
      reason: "transport-blocked" | "unreadable-opening",
      detail: string,
    ) => {
      if (!transportBlockedYards.some((entry) => entry.yardCode === yardCode)) {
        transportBlockedYards.push({ yardCode, reason, detail });
      }
    };

    const transportSession = createChunkTransportSession(now());

    const enqueueClosingPagesIfNeeded = (): boolean => {
      if (phase === "closing" || phase === "complete") return false;

      const allYards = resolveAllYards(input.definition, discoveredYards);
      const blockedSet = new Set(transportBlockedYards.map((entry) => entry.yardCode));
      const guardFailedSet = new Set(guardFailures.map((entry) => entry.yardCode));

      let enqueuedAny = false;

      for (const yard of allYards) {
        if (blockedSet.has(yard.code) || guardFailedSet.has(yard.code)) continue;

        const stats = yardStats.find((entry) => entry.yardCode === yard.code);

        const yardListingCandidates = closingCandidates.filter(
          (candidate) => candidate.yardCode === yard.code,
        );

        const derived = SecondRead.deriveMode(input.definition.pagination, {
          listingPageCount: stats?.listingPages ?? yardListingCandidates.length,
          observedCount: stats?.observedRows ?? 0,
          claimedTotal: stats?.claimedTotal ?? null,
          truncated: stats?.truncated ?? false,
        });

        const pagesForClosing = SecondReadMode.$match(derived, {
          None: () => EMPTY_PAGE_LIST,
          FullYard: () => yardListingCandidates,
          Bookends: () => selectBookendPages(yardListingCandidates),
        });

        for (const candidate of pagesForClosing) {
          const closingPage = makeClosingPage(candidate);

          if (!doneKeySet.has(closingPage.key)) {
            waiting.push(closingPage);
            enqueuedAny = true;
          }
        }
      }

      if (enqueuedAny) {
        phase = "closing";
      }

      return enqueuedAny;
    };

    // 4. Execute pages within chunk page cap and chunk wall budget.
    while (pagesExecutedThisChunk < limits.maxPagesPerChunk) {
      // Mid-chunk lifetime expiry check
      const midExpiry = handleLifetimeCheck();

      if (midExpiry === "restarted") {
        // Freshly reset local working state from restarted `progress` and continue cleanly
        waiting.length = 0;
        waiting.push(...progress.waiting);
        doneKeySet.clear();
        closingCandidates.length = 0;
        yardStats.length = 0;
        unreadableSlices.length = 0;
        enrichmentDiscrepancies.length = 0;
        guardFailures.length = 0;
        transportBlockedYards.length = 0;
        discoveredYards.length = 0;
        vehicleParts.length = 0;
        closingVehicleParts.length = 0;
        observedVinParts.length = 0;
        receiptParts.length = 0;
        carryFingerprints.length = 0;
        stagedOpeningVehicles.length = 0;
        stagedClosingVehicles.length = 0;
        stagedObservedVins.length = 0;
        stagedReceipts.length = 0;
        seenOpeningVinsByYard.clear();
        phase = progress.phase;
        sourceState = progress.sourceState;
        counts = { ...progress.counts };
        continue;
      }

      if (midExpiry === "expired-second") {
        yield* flushStagedBuffers();
        const packed = yield* packProgress(snapshotProgress());

        return ChunkRunOutcome.Failed({
          cursor: packed.envelope,
          reason: `Census lifetime expired a second time in the same attempt for ${progress.source} (${progress.runId}).`,
          outcomes: [],
          diagnostics: buildDiagnostics(),
        });
      }

      if (waiting.length === 0) {
        const enteredClosing = enqueueClosingPagesIfNeeded();

        if (!enteredClosing) {
          phase = "complete";
          break;
        }
      }

      const nextPage = waiting.shift();

      if (nextPage === undefined) break;

      if (doneKeySet.has(nextPage.key)) continue;

      // Skip remaining pages for a yard that is already guard-failed or transport-blocked.
      if (
        nextPage.yardCode !== undefined &&
        (transportBlockedYards.some((entry) => entry.yardCode === nextPage.yardCode) ||
          guardFailures.some((entry) => entry.yardCode === nextPage.yardCode))
      ) {
        doneKeySet.add(nextPage.key);
        continue;
      }

      if (phase === "opening") {
        phase = "crawling";
      }

      // Preload KV hit if page declares kvCacheKey
      const kvHits = new Map<string, JsonRecord>();

      if (nextPage.kvCacheKey !== undefined) {
        const hit = yield* EngineProgress.readKvEntry(
          input.partStore,
          input.definition.source,
          nextPage.kvCacheKey,
          now(),
        );

        if (hit !== null) {
          kvHits.set(nextPage.kvCacheKey, hit);
        }
      }

      const fetchResult = yield* Effect.result(
        EngineTransport.executePage({
          site: input.definition.site,
          page: nextPage,
          limits,
          transports: input.transports,
          session: transportSession,
          now,
          sleep,
        }),
      );

      if (Result.isFailure(fetchResult)) {
        const failure = fetchResult.failure;

        // Handle classified transport failures cleanly
        if (TransportFailure.$is("ChunkWallBudgetExceeded")(failure)) {
          waiting.unshift(nextPage);
          yield* flushStagedBuffers();
          const packed = yield* packProgress(snapshotProgress());

          return ChunkRunOutcome.Continue({
            cursor: packed.envelope,
            diagnostics: buildDiagnostics(),
          });
        }

        if (TransportFailure.$is("RateLimited")(failure)) {
          waiting.unshift(nextPage);
          yield* flushStagedBuffers();
          const packed = yield* packProgress(snapshotProgress());
          const deferMs = computeDeferredCooldownMs(failure.retryAfterMs, limits);

          return ChunkRunOutcome.Defer({
            cursor: packed.envelope,
            deferMs,
            reason: failure.detail,
            diagnostics: buildDiagnostics(),
          });
        }

        const failureDetail = TransportFailure.$match(failure, {
          Refusal: ({ detail }) => detail,
          Timeout: ({ detail }) => detail,
          ServerError: ({ detail }) => detail,
          TruncatedBody: ({ detail }) => detail,
          NetworkError: ({ detail }) => detail,
          AdapterMissing: ({ kind, url }) =>
            `No TransportAdapter registered for kind "${kind}" (needed for ${url}).`,
          RateLimited: ({ detail }) => detail,
          ChunkWallBudgetExceeded: ({ url }) => `Chunk wall budget exceeded for ${url}.`,
        });

        // Slice-level transport failure -> #1264 partial unreadable-slice preservation
        if (nextPage.yardCode !== undefined && nextPage.slice !== undefined) {
          unreadableSlices.push({
            yardCode: nextPage.yardCode,
            sliceKey: nextPage.slice.key,
            make: nextPage.slice.make,
            model: nextPage.slice.model,
            reason: failureDetail,
            advertisedCount: nextPage.slice.advertisedCount,
          });
          doneKeySet.add(nextPage.key);
          pagesExecutedThisChunk += 1;
          continue;
        }

        // Yard-level transport failure -> mark yard blocked so sibling yards still publish
        if (nextPage.yardCode !== undefined) {
          if (TransportFailure.$is("TruncatedBody")(failure)) {
            upsertYardStats(yardStats, nextPage.yardCode, { truncated: true });
          }

          markYardBlocked(nextPage.yardCode, "transport-blocked", failureDetail);
          doneKeySet.add(nextPage.key);
          pagesExecutedThisChunk += 1;
          continue;
        }

        // Source-level transport block (directory/entry page) -> retry later, never terminal rejection
        waiting.unshift(nextPage);
        yield* flushStagedBuffers();
        const packed = yield* packProgress(snapshotProgress());

        return ChunkRunOutcome.RetryLater({
          cursor: packed.envelope,
          retryAfterMs: computeDeferredCooldownMs(null, limits),
          reason: failureDetail,
          outcomes: [],
          diagnostics: buildDiagnostics(),
        });
      }

      let pageBody = fetchResult.success;
      const isSecondRead = isClosingKey(nextPage.key) || nextPage.kind === "closing-check";

      const readPage = (body: PageBody) =>
        Effect.tryPromise({
          try: () =>
            Promise.resolve(
              input.definition.read(nextPage, body, {
                // SAFETY: sourceState matches TState for this SourceDefinition.
                state: sourceState as TState,
                kvHits,
                previousBaseline,
                isSecondRead,
              }),
            ),
          catch: (cause) =>
            cause instanceof Error ? cause.message : `Source read threw: ${String(cause)}`,
        });

      const readResult = yield* Effect.result(readPage(pageBody));

      if (Result.isFailure(readResult)) {
        const reason = readResult.failure;

        if (nextPage.yardCode !== undefined && nextPage.slice !== undefined) {
          unreadableSlices.push({
            yardCode: nextPage.yardCode,
            sliceKey: nextPage.slice.key,
            make: nextPage.slice.make,
            model: nextPage.slice.model,
            reason,
            advertisedCount: nextPage.slice.advertisedCount,
          });
          doneKeySet.add(nextPage.key);
          pagesExecutedThisChunk += 1;
          continue;
        }

        if (nextPage.yardCode !== undefined) {
          markYardBlocked(nextPage.yardCode, "unreadable-opening", reason);
          doneKeySet.add(nextPage.key);
          pagesExecutedThisChunk += 1;
          continue;
        }

        yield* flushStagedBuffers();
        const packed = yield* packProgress(snapshotProgress());

        return ChunkRunOutcome.Failed({
          cursor: packed.envelope,
          reason,
          outcomes: [],
          diagnostics: buildDiagnostics(),
        });
      }

      let outcome = readResult.success;

      // Refinement #7: An empty page served from a cache (cf-cache-status: HIT or age > 0)
      // is NEVER proof that cars are gone. Attempt one uncached retry; if still cached & empty,
      // preserve via unreadable slice or mark yard unreadable-opening (KeptYard).
      const returnedNoCars = (outcome.cars?.length ?? 0) === 0;
      const isInventoryPage = nextPage.kind === "listing" || nextPage.kind === "closing-check";

      if (returnedNoCars && isInventoryPage && PageBody.isServedFromCache(pageBody.cache)) {
        cachedEmptyRetries += 1;
        emitWarning(
          `Cached empty page detected for ${nextPage.url} (cf-cache-status=${String(pageBody.cache.cfCacheStatus)}, age=${String(pageBody.cache.ageSeconds)}); retrying uncached because cached empty responses never prove cars are gone.`,
        );

        const uncachedResult = yield* Effect.result(
          EngineTransport.executePage({
            site: input.definition.site,
            page: nextPage,
            limits,
            transports: input.transports,
            session: transportSession,
            now,
            sleep,
            bypassCache: true,
          }),
        );

        let resolvedFresh = false;

        if (Result.isSuccess(uncachedResult)) {
          const freshBody = uncachedResult.success;
          const freshReadResult = yield* Effect.result(readPage(freshBody));

          if (Result.isSuccess(freshReadResult)) {
            const freshOutcome = freshReadResult.success;
            const freshStillEmpty = (freshOutcome.cars?.length ?? 0) === 0;

            if (!freshStillEmpty || !PageBody.isServedFromCache(freshBody.cache)) {
              pageBody = freshBody;
              outcome = freshOutcome;
              resolvedFresh = true;
            }
          }
        }

        if (!resolvedFresh) {
          cachedEmptyPreserved += 1;
          const cacheReason = `Empty page served from cache (cf-cache-status=${String(pageBody.cache.cfCacheStatus)}, age=${String(pageBody.cache.ageSeconds)}) is never proof that cars are gone.`;

          if (nextPage.yardCode !== undefined && nextPage.slice !== undefined) {
            unreadableSlices.push({
              yardCode: nextPage.yardCode,
              sliceKey: nextPage.slice.key,
              make: nextPage.slice.make,
              model: nextPage.slice.model,
              reason: cacheReason,
              advertisedCount: nextPage.slice.advertisedCount,
            });
          } else if (nextPage.yardCode !== undefined) {
            markYardBlocked(nextPage.yardCode, "unreadable-opening", cacheReason);
          }

          stagedReceipts.push({
            key: nextPage.key,
            kind: nextPage.kind,
            yardCode: nextPage.yardCode ?? null,
            sliceKey: nextPage.slice?.key ?? null,
            requestSha256: requestSha256(nextPage),
            bodySha256: pageBody.sha256,
            bytes: pageBody.bytes,
            rowCount: 0,
            claimedTotal: outcome.claimedTotal?.count ?? null,
            status: pageBody.status,
            cfCacheStatus: pageBody.cache.cfCacheStatus,
            ageSeconds: pageBody.cache.ageSeconds,
            completedAt: now(),
          });

          doneKeySet.add(nextPage.key);
          counts = {
            ...counts,
            pagesDone: counts.pagesDone + 1,
            totalBytes: counts.totalBytes + pageBody.bytes,
          };
          pagesExecutedThisChunk += 1;
          continue;
        }
      }

      // Apply discovered yards
      if (outcome.discoveredYards !== undefined) {
        for (const yard of outcome.discoveredYards) {
          if (!discoveredYards.some((existing) => existing.code === yard.code)) {
            discoveredYards.push(yard);
          }
        }
      }

      // Apply guard failures
      if (outcome.yardGuardFailure !== undefined) {
        guardFailures.push(outcome.yardGuardFailure);
      }

      // Apply unreadable slice signal or transient-empty signal
      if (outcome.unreadable !== undefined) {
        unreadableSlices.push(outcome.unreadable);
      } else if (outcome.empty?.kind === "transient-empty") {
        if (nextPage.yardCode !== undefined && nextPage.slice !== undefined) {
          unreadableSlices.push({
            yardCode: nextPage.yardCode,
            sliceKey: nextPage.slice.key,
            make: nextPage.slice.make,
            model: nextPage.slice.model,
            reason: outcome.empty.reason,
            advertisedCount: nextPage.slice.advertisedCount,
          });
        } else if (nextPage.yardCode !== undefined) {
          markYardBlocked(nextPage.yardCode, "unreadable-opening", outcome.empty.reason);
        }
      }

      // Record authoritative-roster vs enrichment-list discrepancies (platform-declared)
      if (!isSecondRead && outcome.enrichmentDiscrepancies !== undefined) {
        for (const discrepancy of outcome.enrichmentDiscrepancies) {
          enrichmentDiscrepancies.push(discrepancy);
        }
      }

      // Persist KV writes to R2
      if (outcome.kvWrites !== undefined) {
        const writeNow = now();

        for (const kvWrite of outcome.kvWrites) {
          yield* EngineProgress.writeKvEntry(
            input.partStore,
            input.definition.source,
            kvWrite.key,
            kvWrite.value,
            writeNow + kvWrite.ttlSeconds * 1_000,
          );
        }
      }

      // Record carry fingerprint for next-day incremental runs
      if (outcome.carryFingerprint !== undefined) {
        carryFingerprints.push(outcome.carryFingerprint);
      }

      // Process emitted raw rows through `toVehicle` -> `VehicleResult` (NEVER null)
      const allYards = resolveAllYards(input.definition, discoveredYards);
      const emittedCars = outcome.cars ?? [];

      for (const obs of emittedCars) {
        if (!isSecondRead) {
          counts = { ...counts, raw: counts.raw + 1 };
        }

        const yard = resolveYardByCode(allYards, obs.yardCode);

        if (yard === undefined) {
          if (!isSecondRead) {
            counts = { ...counts, rejected: counts.rejected + 1 };
            rejectedDetails.push({
              yardCode: obs.yardCode,
              reason: `Unknown yard code "${obs.yardCode}" not present in static or discovered roster.`,
              vin: null,
            });
          }

          continue;
        }

        const mapped = input.definition.toVehicle(obs.row, yard);

        VehicleResult.$match(mapped, {
          Accepted: ({ vehicle }) => {
            if (isSecondRead) {
              stagedClosingVehicles.push({ identityKey: obs.identityKey, vehicle });

              return;
            }

            let yardVins = seenOpeningVinsByYard.get(yard.code);

            if (yardVins === undefined) {
              yardVins = new Set<string>();
              seenOpeningVinsByYard.set(yard.code, yardVins);
            }

            if (yardVins.has(vehicle.vin)) {
              counts = { ...counts, duplicates: counts.duplicates + 1 };

              return;
            }

            yardVins.add(vehicle.vin);
            stagedOpeningVehicles.push({ identityKey: obs.identityKey, vehicle });
            stagedObservedVins.push({
              vin: vehicle.vin,
              yardCode: yard.code,
              identityKey: obs.identityKey,
              accepted: true,
              rejectionReason: null,
            });
            counts = { ...counts, accepted: counts.accepted + 1 };
          },
          Rejected: ({ reason, vin }) => {
            if (isSecondRead) return;

            counts = { ...counts, rejected: counts.rejected + 1 };
            rejectedDetails.push({
              yardCode: yard.code,
              reason,
              vin: vin ?? null,
            });

            if (vin !== undefined && vin.trim().length > 0) {
              stagedObservedVins.push({
                vin: vin.trim().toUpperCase(),
                yardCode: yard.code,
                identityKey: obs.identityKey,
                accepted: false,
                rejectionReason: reason,
              });
            }
          },
        });
      }

      // Process explicit source-level rejected observations (preserving valid VINs)
      if (!isSecondRead && outcome.rejected !== undefined) {
        for (const rej of outcome.rejected) {
          counts = { ...counts, raw: counts.raw + 1, rejected: counts.rejected + 1 };
          rejectedDetails.push({
            yardCode: rej.yardCode,
            reason: rej.detail ?? rej.reason,
            vin: rej.vin,
          });

          if (rej.vin !== null && rej.vin.trim().length > 0) {
            stagedObservedVins.push({
              vin: rej.vin.trim().toUpperCase(),
              yardCode: rej.yardCode,
              identityKey: rej.vin.trim().toUpperCase(),
              accepted: false,
              rejectionReason: rej.detail ?? rej.reason,
            });
          }
        }
      }

      // Track opening listing pages and per-yard totals for derived second-read strategy
      if (!isSecondRead && nextPage.kind === "listing" && nextPage.yardCode !== undefined) {
        if (!closingCandidates.some((existing) => existing.key === nextPage.key)) {
          closingCandidates.push(nextPage);
        }

        upsertYardStats(yardStats, nextPage.yardCode, {
          listingPages: 1,
          observedRows: emittedCars.length,
          claimedTotal:
            outcome.claimedTotal?.scope === "yard" ? outcome.claimedTotal.count : undefined,
        });
      }

      // Enqueue newly discovered next pages (deduped against doneKeys and waiting)
      if (!isSecondRead && outcome.next !== undefined) {
        for (const nextReq of outcome.next) {
          if (
            !doneKeySet.has(nextReq.key) &&
            !waiting.some((existing) => existing.key === nextReq.key)
          ) {
            waiting.push(nextReq);
          }
        }
      }

      // Update compact source scratch state
      if (outcome.state !== undefined) {
        sourceState = outcome.state;
      }

      // Record page receipt into R2 batch (NEVER inline in cursor)
      stagedReceipts.push({
        key: nextPage.key,
        kind: nextPage.kind,
        yardCode: nextPage.yardCode ?? null,
        sliceKey: nextPage.slice?.key ?? null,
        requestSha256: requestSha256(nextPage),
        bodySha256: pageBody.sha256,
        bytes: pageBody.bytes,
        rowCount: emittedCars.length,
        claimedTotal: outcome.claimedTotal?.count ?? null,
        status: pageBody.status,
        cfCacheStatus: pageBody.cache.cfCacheStatus,
        ageSeconds: pageBody.cache.ageSeconds,
        completedAt: now(),
      });

      doneKeySet.add(nextPage.key);
      counts = {
        ...counts,
        pagesDone: counts.pagesDone + 1,
        totalBytes: counts.totalBytes + pageBody.bytes,
      };
      pagesExecutedThisChunk += 1;

      if (stagedOpeningVehicles.length >= ENGINE_LIMITS.maxVehiclesPerPart) {
        yield* flushStagedBuffers();
      }
    }

    // Check if frontier exhausted right at the end of this chunk's page budget
    if (waiting.length === 0 && phase !== "complete") {
      const enteredClosing = enqueueClosingPagesIfNeeded();

      if (!enteredClosing) {
        phase = "complete";
      }
    }

    yield* flushStagedBuffers();

    // If not complete yet, pack cursor (spilling to R2 if > 1 MiB) and yield Continue.
    if (phase !== "complete") {
      const packed = yield* packProgress(snapshotProgress());

      return ChunkRunOutcome.Continue({
        cursor: packed.envelope,
        diagnostics: buildDiagnostics(),
      });
    }

    // 5. Finalize all yards into branded YardOutcomes (AcceptedYard | KeptYard | ConfirmedClosedYard)
    const allYards = resolveAllYards(input.definition, discoveredYards);
    const openingEntries = yield* readAllVehiclesFromParts(input.partStore, vehicleParts);
    const closingEntries = yield* readAllVehiclesFromParts(input.partStore, closingVehicleParts);

    const openingByYard = groupEntriesByYard(openingEntries);
    const closingByYard = groupEntriesByYard(closingEntries);

    const outcomes: YardOutcome[] = [];
    const finalizedAcceptedEntries: StagedVehicleEntry[] = [];
    let needsFinalVehicleRewrite = false;

    for (const yard of allYards) {
      const priorCount = input.priorState?.priorCountsByYard.get(yard.code) ?? 0;

      // 5a. Owner/config guard failure -> KeptYard
      const guardFailure = guardFailures.find((entry) => entry.yardCode === yard.code);

      if (guardFailure !== undefined) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: "owner-or-config-changed",
            detail: guardFailure.detail,
            priorCount,
            observedCount: null,
          }),
        );
        continue;
      }

      // 5b. Transport blocked or unreadable opening -> KeptYard
      const blocked = transportBlockedYards.find((entry) => entry.yardCode === yard.code);

      if (blocked !== undefined) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: blocked.reason,
            detail: blocked.detail,
            priorCount,
            observedCount: null,
          }),
        );
        continue;
      }

      let yardEntries = openingByYard.get(yard.code) ?? [];
      const observedCount = yardEntries.length;

      // 5c. Partial unreadable-slice preservation (#1264) + asymmetric authoritative-roster
      // vs enrichment-list reconciliation:
      // 1. On yard's roster & already in prior inventory (stock + YMM agree): present, seen today
      //    (fresh last_seen_at, prior VIN), NOT counted in 30% hold threshold.
      // 2. On yard's roster, new, no VIN yet: left out, reported in waitingForVinCount, counted in 30%.
      // 3. Only in enrichment API: yard no longer lists it -> missing in normal 72h way (NOT kept, NOT in 30%).
      // 4. Conflicting: keep existing prior car with own last_seen_at unchanged, counted in 30%.
      // 5. 30% hold threshold counts ONLY unsettled items: unreadable slices + conflicts + waitingForVin.
      const yardUnreadableSlices = unreadableSlices.filter((slice) => slice.yardCode === yard.code);

      const yardDiscrepancies = enrichmentDiscrepancies.filter(
        (item) => item.yardCode === yard.code,
      );

      const preservedSlices: PreservedSliceSummary[] = [];
      const keptConflicts: KeptConflictSummary[] = [];
      const seenVins = new Set(yardEntries.map((entry) => entry.vehicle.vin));
      const addedEntries: StagedVehicleEntry[] = [];
      let unreadableSlicePreservedCount = 0;
      let confirmedFromPriorRoster = 0;
      let waitingForVinCount = 0;
      let enrichmentOnlyDroppedCount = 0;
      let conflictCount = 0;

      if (yardUnreadableSlices.length > 0) {
        for (const slice of yardUnreadableSlices) {
          const priorSliceVehicles =
            input.priorState?.priorVehiclesByYardSlice?.get(`${yard.code}::${slice.sliceKey}`) ??
            [];

          let addedForSlice = 0;

          for (const priorVehicle of priorSliceVehicles) {
            if (seenVins.has(priorVehicle.vin)) continue;
            seenVins.add(priorVehicle.vin);
            addedEntries.push({ identityKey: priorVehicle.vin, vehicle: priorVehicle });
            addedForSlice += 1;
            unreadableSlicePreservedCount += 1;
          }

          const sliceRatio = priorCount > 0 ? addedForSlice / priorCount : 1;

          preservedSlices.push({
            sliceKey: slice.sliceKey,
            reason: slice.reason,
            preservedVehicleCount: addedForSlice,
            preservedRatioOfPrior: sliceRatio,
          });
        }
      }

      if (yardDiscrepancies.length > 0) {
        const priorYardVehicles = input.priorState?.priorVehiclesByYard?.get(yard.code) ?? [];
        const priorByVin = new Map<string, PreservedPriorVehicle>();
        const priorByStock = new Map<string, PreservedPriorVehicle>();

        for (const priorItem of priorYardVehicles) {
          priorByVin.set(priorItem.vehicle.vin.toUpperCase(), priorItem);

          if (priorItem.vehicle.stockNumber !== null) {
            priorByStock.set(priorItem.vehicle.stockNumber.toUpperCase(), priorItem);
          }
        }

        const handledStocks = new Set<string>();

        for (const item of yardDiscrepancies) {
          const stockKey = item.stockNumber.trim().toUpperCase();

          if (handledStocks.has(stockKey)) continue;
          handledStocks.add(stockKey);

          if (item.kind === "enrichment-only") {
            // Rule 3: Not on the yard's authoritative roster -> goes missing in the normal 72h way.
            enrichmentOnlyDroppedCount += 1;
            continue;
          }

          const priorByStockMatch = priorByStock.get(stockKey);

          if (item.kind === "roster-only") {
            if (priorByStockMatch !== undefined) {
              if (AuthoritativeRosterJoin.ymmAgrees(item, priorByStockMatch.vehicle)) {
                // Rule 1: On yard's roster & in prior inventory with agreeing YMM -> seen today!
                if (!seenVins.has(priorByStockMatch.vehicle.vin)) {
                  seenVins.add(priorByStockMatch.vehicle.vin);
                  addedEntries.push({
                    identityKey: item.stockNumber,
                    vehicle: priorByStockMatch.vehicle,
                    // No preservedLastSeenAt -> publication updates last_seen_at to today!
                  });
                  confirmedFromPriorRoster += 1;
                }
              } else {
                // Rule 4: Stock matched prior inventory but YMM conflicts -> keep existing car with own last_seen_at!
                conflictCount += 1;

                if (!seenVins.has(priorByStockMatch.vehicle.vin)) {
                  seenVins.add(priorByStockMatch.vehicle.vin);
                  addedEntries.push({
                    identityKey: item.stockNumber,
                    vehicle: priorByStockMatch.vehicle,
                    preservedLastSeenAt: priorByStockMatch.lastSeenAt,
                  });
                  keptConflicts.push({
                    stockNumber: item.stockNumber,
                    vin: priorByStockMatch.vehicle.vin,
                    detail: `Roster YMM (${String(item.year)} ${String(item.make)} ${String(item.model)}) conflicts with prior inventory (${priorByStockMatch.vehicle.year} ${priorByStockMatch.vehicle.make} ${priorByStockMatch.vehicle.model}).`,
                    preservedLastSeenAt: priorByStockMatch.lastSeenAt,
                  });
                }
              }
            } else {
              // Rule 2: On yard's roster, new, no VIN yet -> leave out & report lag count.
              waitingForVinCount += 1;
            }

            continue;
          }

          // item.kind === "conflict" (Rule 4)
          conflictCount += 1;

          const priorMatch =
            priorByStockMatch ??
            (item.vin !== null ? priorByVin.get(item.vin.toUpperCase()) : undefined);

          if (priorMatch !== undefined && !seenVins.has(priorMatch.vehicle.vin)) {
            seenVins.add(priorMatch.vehicle.vin);
            addedEntries.push({
              identityKey: item.stockNumber,
              vehicle: priorMatch.vehicle,
              preservedLastSeenAt: priorMatch.lastSeenAt,
            });
            keptConflicts.push({
              stockNumber: item.stockNumber,
              vin: priorMatch.vehicle.vin,
              detail: item.detail,
              preservedLastSeenAt: priorMatch.lastSeenAt,
            });
          }
        }
      }

      totalWaitingForVinCount += waitingForVinCount;
      totalEnrichmentOnlyDroppedCount += enrichmentOnlyDroppedCount;
      totalConfirmedFromPriorRoster += confirmedFromPriorRoster;
      totalConflictCount += conflictCount;

      // Rule 5: 30% hold threshold counts ONLY unsettled items: unreadable slices + conflicts + waitingForVin.
      const unsettledCount = unreadableSlicePreservedCount + conflictCount + waitingForVinCount;
      const confirmedTotal = observedCount + confirmedFromPriorRoster;

      const shareDenominator = Math.max(priorCount, confirmedTotal + unsettledCount);

      const unsettledShareRatio =
        shareDenominator > 0
          ? unsettledCount / shareDenominator
          : yardUnreadableSlices.length > 0
            ? 1
            : 0;

      if (
        (yardUnreadableSlices.length > 0 || yardDiscrepancies.length > 0) &&
        unsettledShareRatio > ENGINE_LIMITS.unreadableSliceMaxRatio
      ) {
        const capReason: KeptYardReason =
          yardDiscrepancies.length > 0
            ? "unsettled-share-cap-exceeded"
            : "unreadable-slice-cap-exceeded";

        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: capReason,
            detail: `Unsettled share for ${yard.code} is ${(unsettledShareRatio * 100).toFixed(1)}% (${unreadableSlicePreservedCount} unreadable-slice + ${conflictCount} conflicts + ${waitingForVinCount} waiting-for-VIN out of ${shareDenominator}), exceeding ${ENGINE_LIMITS.unreadableSliceMaxRatio * 100}% cap.`,
            priorCount,
            observedCount: confirmedTotal,
          }),
        );
        continue;
      }

      if (addedEntries.length > 0) {
        yardEntries = [...yardEntries, ...addedEntries];
        needsFinalVehicleRewrite = true;
      }

      // 5d. Derived second-read comparison (order/ID/daysInYard/signed-URL independent;
      // changed cars count as turnover and keep closing values!)
      const stats = yardStats.find((entry) => entry.yardCode === yard.code);

      const yardListingCandidates = closingCandidates.filter(
        (candidate) => candidate.yardCode === yard.code,
      );

      const derivedMode = SecondRead.deriveMode(input.definition.pagination, {
        listingPageCount: stats?.listingPages ?? yardListingCandidates.length,
        observedCount: stats?.observedRows ?? observedCount,
        claimedTotal: stats?.claimedTotal ?? null,
        truncated: stats?.truncated ?? false,
      });

      const secondReadOutcome: {
        readonly verdict: SecondReadPassedVerdict | null;
        readonly driftDetail: string | null;
        readonly resolvedEntries: readonly StagedVehicleEntry[];
      } = SecondReadMode.$match(derivedMode, {
        None: ({ reason }) => ({
          verdict: SecondReadPassedVerdict.NotApplicable({ reason }),
          driftDetail: null,
          resolvedEntries: yardEntries,
        }),
        FullYard: () => {
          const yardClosing = closingByYard.get(yard.code) ?? [];

          const comparison = SecondRead.compare(
            yardEntries.map((entry) => toComparableVehicleView(entry.vehicle, entry.identityKey)),
            yardClosing.map((entry) => toComparableVehicleView(entry.vehicle, entry.identityKey)),
          );

          return SecondReadComparisonResult.$match(comparison, {
            Passed: ({ removed, added, changed, tolerance, closingOverrides }) => {
              const updated = SecondRead.applyClosingValues(
                yardEntries,
                yardClosing,
                closingOverrides,
              );

              if (closingOverrides.size > 0) {
                needsFinalVehicleRewrite = true;
              }

              return {
                verdict: SecondReadPassedVerdict.Passed({ removed, added, changed, tolerance }),
                driftDetail: null,
                resolvedEntries: updated,
              };
            },
            Drifted: ({ detail }) => ({
              verdict: null,
              driftDetail: detail,
              resolvedEntries: yardEntries,
            }),
          });
        },
        Bookends: () => {
          const yardClosing = closingByYard.get(yard.code) ?? [];
          const closingIds = new Set(yardClosing.map((entry) => entry.identityKey));

          const comparableOpening = yardEntries.filter((entry) =>
            closingIds.has(entry.identityKey),
          );

          const openViews = (comparableOpening.length > 0 ? comparableOpening : yardEntries).map(
            (entry) => toComparableVehicleView(entry.vehicle, entry.identityKey),
          );

          const closeViews = yardClosing.map((entry) =>
            toComparableVehicleView(entry.vehicle, entry.identityKey),
          );

          const comparison = SecondRead.compare(openViews, closeViews);

          return SecondReadComparisonResult.$match(comparison, {
            Passed: ({ removed, added, changed, tolerance, closingOverrides }) => {
              const updated = SecondRead.applyClosingValues(
                yardEntries,
                yardClosing,
                closingOverrides,
              );

              if (closingOverrides.size > 0) {
                needsFinalVehicleRewrite = true;
              }

              return {
                verdict: SecondReadPassedVerdict.Passed({ removed, added, changed, tolerance }),
                driftDetail: null,
                resolvedEntries: updated,
              };
            },
            Drifted: ({ detail }) => ({
              verdict: null,
              driftDetail: detail,
              resolvedEntries: yardEntries,
            }),
          });
        },
      });

      if (secondReadOutcome.verdict === null) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: "second-read-drift",
            detail: secondReadOutcome.driftDetail ?? `Second-read drift detected for ${yard.code}.`,
            priorCount,
            observedCount,
          }),
        );
        continue;
      }

      yardEntries = [...secondReadOutcome.resolvedEntries];
      const finalCount = yardEntries.length;

      // 5e. Per-yard drop guard (prior >= 50 & drop > 60% -> 3 days; prior > 0 dropping to 0 -> 2 or 3 days)
      const isZeroDrop = priorCount > 0 && finalCount === 0;

      const isLargeDrop =
        priorCount >= ENGINE_LIMITS.dropGuardMinPrior &&
        (priorCount - finalCount) / priorCount > ENGINE_LIMITS.dropGuardMaxDropRatio;

      if (isZeroDrop || isLargeDrop) {
        const requiredDays: 2 | 3 =
          priorCount >= ENGINE_LIMITS.dropGuardMinPrior
            ? ENGINE_LIMITS.dropGuardLargeConfirmDays
            : ENGINE_LIMITS.dropGuardSmallConfirmDays;

        const priorFlagged = input.priorState?.dropGuardHistoryByYard?.get(yard.code) ?? [];
        const flaggedDays = mergeDropGuardDays(priorFlagged, input.day);

        if (flaggedDays.length < requiredDays) {
          outcomes.push(
            VerifiedYardOutcomes.kept({
              code: yard.code,
              reason: "drop-guard-pending-confirmation",
              detail: `Yard ${yard.code} dropped from ${priorCount} to ${finalCount}; day ${flaggedDays.length} of ${requiredDays} confirmation days within ${ENGINE_LIMITS.dropGuardConfirmWindowDays}-day window.`,
              priorCount,
              observedCount: finalCount,
              dropGuardProgress: { flaggedDays, requiredDays },
            }),
          );
          continue;
        }

        if (isZeroDrop) {
          outcomes.push(
            VerifiedYardOutcomes.confirmedClosed({
              code: yard.code,
              priorCount,
              observedCount: 0,
              confirmedDays: flaggedDays,
              requiredDays,
            }),
          );
          continue;
        }
      }

      // 5f. Parity floor (`initialMinimumCount`)
      if (finalCount < yard.initialMinimumCount) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: "below-minimum-floor",
            detail: `Yard ${yard.code} observed ${finalCount} vehicles, below parity floor ${yard.initialMinimumCount}.`,
            priorCount,
            observedCount: finalCount,
          }),
        );
        continue;
      }

      for (const entry of yardEntries) {
        finalizedAcceptedEntries.push(entry);
      }

      outcomes.push(
        VerifiedYardOutcomes.accepted({
          yard,
          vehicleCount: finalCount,
          observedCount: confirmedTotal,
          preservedSlices,
          confirmedFromPriorRoster,
          waitingForVinCount,
          enrichmentOnlyDroppedCount,
          keptConflicts,
          unsettledShareRatio,
          secondRead: secondReadOutcome.verdict,
        }),
      );
    }

    // Rewrite finalized vehicle parts when closing values replaced changed cars,
    // preserved slices were merged, or some yards were kept while siblings accepted.
    const acceptedYardCount = outcomes.filter((outcome) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(outcome),
    ).length;

    const keptYards = outcomes.flatMap((outcome) =>
      VerifiedYardOutcomes.$is("KeptYard")(outcome) ? [outcome] : [],
    );

    const confirmedClosedCount = outcomes.filter((outcome) =>
      VerifiedYardOutcomes.$is("ConfirmedClosedYard")(outcome),
    ).length;

    let finalVehicleParts: VehiclePartRef[] = vehicleParts;

    if (
      acceptedYardCount > 0 &&
      (needsFinalVehicleRewrite || keptYards.length > 0 || confirmedClosedCount > 0)
    ) {
      finalVehicleParts = [];

      for (
        let offset = 0;
        offset < finalizedAcceptedEntries.length;
        offset += ENGINE_LIMITS.maxVehiclesPerPart
      ) {
        const batch = finalizedAcceptedEntries.slice(
          offset,
          offset + ENGINE_LIMITS.maxVehiclesPerPart,
        );

        const ref = yield* EngineProgress.writeVehiclePart(
          input.partStore,
          scope,
          vehicleParts.length + finalVehicleParts.length,
          batch,
          "opening",
        );

        finalVehicleParts.push(ref);
      }
    }

    // Refinement #3: If ALL yards are KeptYard due to transient drift or transport block,
    // retry later the same day (RetryLater), NEVER terminal validation rejection!
    if (acceptedYardCount === 0 && confirmedClosedCount === 0 && keptYards.length > 0) {
      const allTransient = keptYards.every((kept) => isTransientKeptReason(kept.reason));
      const packed = yield* packProgress(snapshotProgress());

      if (allTransient) {
        return ChunkRunOutcome.RetryLater({
          cursor: packed.envelope,
          retryAfterMs: computeDeferredCooldownMs(null, limits),
          reason: `All ${keptYards.length} yard(s) kept due to transient drift or transport block; retrying later today without terminal rejection.`,
          outcomes,
          diagnostics: buildDiagnostics(),
        });
      }

      return ChunkRunOutcome.Failed({
        cursor: packed.envelope,
        reason: `Zero accepted yards after validation (${keptYards.map((yard) => `${yard.code}:${yard.reason}`).join(", ")}).`,
        outcomes,
        diagnostics: buildDiagnostics(),
      });
    }

    // Save next-day incremental carry baseline to R2 sidecar if source emitted fingerprints.
    let baselineKey: string | null = null;

    if (carryFingerprints.length > 0) {
      const saved = yield* EngineProgress.saveCarryBaseline(
        input.partStore,
        scope,
        carryFingerprints,
      );

      baselineKey = saved.key;
    }

    const finalProgress: EngineProgressV1<TState> = {
      ...snapshotProgress(),
      vehicleParts: finalVehicleParts,
    };

    const packed = yield* packProgress(finalProgress);

    return ChunkRunOutcome.Complete({
      cursor: packed.envelope,
      outcomes,
      vehicleParts: finalVehicleParts,
      observedVinParts,
      receiptParts,
      baselineKey,
      counts,
      diagnostics: buildDiagnostics(),
    });
  });
}
