import { Data, Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { ENGINE_LIMITS, EngineLimits, type LimitOverrideError } from "./limits.ts";
import {
  EngineProgress,
  type EngineCounts,
  type EngineCursorEnvelope,
  type EnginePartStore,
  type EngineProgressV1,
  type ObservedVinPartRef,
  type PartStoreError,
  type ReceiptPartRef,
  type RunKeyScope,
  type StagedVehicleEntry,
  type VehiclePartRef,
} from "./progress.ts";
import type {
  IngestionDay,
  JsonValue,
  KeptYardReason,
  SourceDefinition,
  YardOutcome,
} from "./public.ts";
import { selectClosingPagesForYards } from "./runner-closing.ts";
import { finalizeRunYards, type PriorRunSnapshot } from "./runner-finalize.ts";
import {
  executeSinglePageStep,
  resolveAllYards,
  type ChunkStepState,
  type RejectedVehicleDiagnostic,
} from "./runner-step.ts";
import {
  computeDeferredCooldownMs,
  createChunkTransportSession,
  type TransportRegistry,
} from "./transport.ts";

export type { PriorRunSnapshot, RejectedVehicleDiagnostic };

export interface EngineDiagnostics {
  readonly warnings: readonly string[];
  readonly restartedFromExpiry: boolean;
  readonly cachedEmptyRetries: number;
  readonly cachedEmptyPreserved: number;
  readonly rejectedDetails: readonly RejectedVehicleDiagnostic[];
  readonly cursorSpilledToR2: boolean;
  readonly pagesExecutedThisChunk: number;
  readonly waitingForVinCount: number;
  readonly enrichmentOnlyDroppedCount: number;
  readonly confirmedFromPriorRoster: number;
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

function isTransientKeptReason(reason: KeptYardReason): boolean {
  return (
    reason === "second-read-drift" ||
    reason === "transport-blocked" ||
    reason === "unreadable-opening"
  );
}

function readAllVehicles(
  store: EnginePartStore,
  parts: readonly VehiclePartRef[],
): Effect.Effect<readonly StagedVehicleEntry[], PartStoreError> {
  return Effect.gen(function* () {
    const all: StagedVehicleEntry[] = [];

    for (const ref of parts) {
      for (const entry of yield* EngineProgress.readVehiclePart(store, ref)) all.push(entry);
    }

    return all;
  });
}

function flushBatched<T, TRef>(
  items: T[],
  batchSize: number,
  target: TRef[],
  writeBatch: (ordinal: number, batch: readonly T[]) => Effect.Effect<TRef, PartStoreError>,
): Effect.Effect<void, PartStoreError> {
  return Effect.gen(function* () {
    for (let offset = 0; offset < items.length; offset += batchSize) {
      target.push(yield* writeBatch(target.length, items.slice(offset, offset + batchSize)));
    }

    items.length = 0;
  });
}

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

    let restartedFromExpiry = false;
    let cursorSpilledToR2 = false;
    let waitingForVinCount = 0;
    let enrichmentOnlyDroppedCount = 0;
    let confirmedFromPriorRoster = 0;
    let conflictCount = 0;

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
        sourceState: started.initialState,
      };
    };

    const packProgress = (target: EngineProgressV1<TState>) =>
      EngineProgress.packCursor(target, input.partStore, {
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

    let progress: EngineProgressV1<TState>;

    if (input.cursor === null) {
      progress = buildFreshProgress(0);
    } else {
      const unpacked = yield* EngineProgress.unpackCursor(input.cursor, input.partStore, {
        source: input.definition.source,
        runId: input.runId,
      });

      progress = {
        ...unpacked,
        // SAFETY: sourceState was serialized from this SourceDefinition's TState in an earlier chunk.
        sourceState: unpacked.sourceState as TState,
      };
    }

    const checkLifetime = (): "ok" | "restarted" | "expired-second" => {
      const currentTime = now();

      if (currentTime < progress.lifetimeExpiresAt && currentTime >= progress.startedAt) {
        return "ok";
      }

      if (progress.restartsThisAttempt < limits.maxInAttemptRestarts) {
        restartedFromExpiry = true;
        emitWarning(
          `Census lifetime expired for ${progress.source} (${progress.runId}); restarting cleanly from page 1 in the same attempt.`,
        );
        progress = buildFreshProgress(progress.restartsThisAttempt + 1);

        return "restarted";
      }

      return "expired-second";
    };

    const initStepState = (base: EngineProgressV1<TState>): ChunkStepState<TState> => ({
      waiting: [...base.waiting],
      doneKeySet: new Set<string>(base.doneKeys),
      closingCandidates: [...base.closingCandidates],
      yardStats: [...base.yardStats],
      unreadableSlices: [...base.unreadableSlices],
      enrichmentDiscrepancies: [...base.enrichmentDiscrepancies],
      guardFailures: [...base.guardFailures],
      transportBlockedYards: [...base.transportBlockedYards],
      discoveredYards: [...base.discoveredYards],
      stagedOpeningVehicles: [],
      stagedClosingVehicles: [],
      stagedObservedVins: [],
      stagedReceipts: [],
      seenOpeningVinsByYard: new Map<string, Set<string>>(),
      rejectedDetails: [],
      counts: { ...base.counts },
      // SAFETY: base.sourceState is initialized from TState.
      sourceState: base.sourceState as TState,
      cachedEmptyRetries: 0,
      cachedEmptyPreserved: 0,
      pagesExecutedThisChunk: 0,
    });

    const initialExpiry = checkLifetime();
    let stepState = initStepState(progress);

    const buildDiagnostics = (): EngineDiagnostics => ({
      warnings,
      restartedFromExpiry,
      cachedEmptyRetries: stepState.cachedEmptyRetries,
      cachedEmptyPreserved: stepState.cachedEmptyPreserved,
      rejectedDetails: stepState.rejectedDetails,
      cursorSpilledToR2,
      pagesExecutedThisChunk: stepState.pagesExecutedThisChunk,
      waitingForVinCount,
      enrichmentOnlyDroppedCount,
      confirmedFromPriorRoster,
      conflictCount,
    });

    if (initialExpiry === "expired-second") {
      const packed = yield* packProgress(progress);

      return ChunkRunOutcome.Failed({
        cursor: packed.envelope,
        reason: `Census lifetime expired a second time in the same attempt for ${progress.source} (${progress.runId}).`,
        outcomes: [],
        diagnostics: buildDiagnostics(),
      });
    }

    const vehicleParts: VehiclePartRef[] = [...progress.vehicleParts];
    const closingVehicleParts: VehiclePartRef[] = [...progress.closingVehicleParts];
    const observedVinParts: ObservedVinPartRef[] = [...progress.observedVinParts];
    const receiptParts: ReceiptPartRef[] = [...progress.receiptParts];
    let phase = progress.phase;

    if (vehicleParts.length > 0) {
      for (const entry of yield* readAllVehicles(input.partStore, vehicleParts)) {
        let set = stepState.seenOpeningVinsByYard.get(entry.vehicle.locationCode);

        if (set === undefined) {
          set = new Set<string>();
          stepState.seenOpeningVinsByYard.set(entry.vehicle.locationCode, set);
        }

        set.add(entry.vehicle.vin);
      }
    }

    const flushStaged = () =>
      Effect.gen(function* () {
        yield* flushBatched(
          stepState.stagedOpeningVehicles,
          ENGINE_LIMITS.maxVehiclesPerPart,
          vehicleParts,
          (ordinal, batch) =>
            EngineProgress.writeVehiclePart(input.partStore, scope, ordinal, batch, "opening"),
        );

        yield* flushBatched(
          stepState.stagedClosingVehicles,
          ENGINE_LIMITS.maxVehiclesPerPart,
          closingVehicleParts,
          (ordinal, batch) =>
            EngineProgress.writeVehiclePart(input.partStore, scope, ordinal, batch, "closing"),
        );

        if (stepState.stagedObservedVins.length > 0) {
          observedVinParts.push(
            yield* EngineProgress.writeObservedVinPart(
              input.partStore,
              scope,
              observedVinParts.length,
              stepState.stagedObservedVins,
            ),
          );
          stepState.stagedObservedVins.length = 0;
        }

        yield* flushBatched(
          stepState.stagedReceipts,
          ENGINE_LIMITS.maxReceiptsPerPart,
          receiptParts,
          (ordinal, batch) =>
            EngineProgress.writeReceiptPart(input.partStore, scope, ordinal, batch),
        );
      });

    const snapshotProgress = (
      overrideVehicleParts?: readonly VehiclePartRef[],
    ): EngineProgressV1<TState> => ({
      version: 1,
      source: progress.source,
      day: progress.day,
      runId: progress.runId,
      startedAt: progress.startedAt,
      lifetimeExpiresAt: progress.lifetimeExpiresAt,
      restartsThisAttempt: progress.restartsThisAttempt,
      phase,
      waiting: stepState.waiting,
      doneKeys: [...stepState.doneKeySet],
      closingCandidates: stepState.closingCandidates,
      counts: stepState.counts,
      yardStats: stepState.yardStats,
      unreadableSlices: stepState.unreadableSlices,
      enrichmentDiscrepancies: stepState.enrichmentDiscrepancies,
      guardFailures: stepState.guardFailures,
      transportBlockedYards: stepState.transportBlockedYards,
      discoveredYards: stepState.discoveredYards,
      vehicleParts: overrideVehicleParts ?? vehicleParts,
      closingVehicleParts,
      observedVinParts,
      receiptParts,
      sourceState: stepState.sourceState,
    });

    const flushAndPack = () =>
      flushStaged().pipe(Effect.andThen(Effect.suspend(() => packProgress(snapshotProgress()))));

    const enqueueClosingIfNeeded = (): boolean => {
      if (phase === "closing" || phase === "complete") return false;

      const closingPages = selectClosingPagesForYards({
        pagination: input.definition.pagination,
        yards: resolveAllYards(input.definition, stepState.discoveredYards),
        closingCandidates: stepState.closingCandidates,
        yardStats: stepState.yardStats,
        transportBlockedYards: stepState.transportBlockedYards,
        guardFailures: stepState.guardFailures,
        doneKeySet: stepState.doneKeySet,
      });

      if (closingPages.length === 0) return false;

      for (const closingPage of closingPages) stepState.waiting.push(closingPage);
      phase = "closing";

      return true;
    };

    const transportSession = createChunkTransportSession(now());

    while (stepState.pagesExecutedThisChunk < limits.maxPagesPerChunk) {
      const midExpiry = checkLifetime();

      if (midExpiry === "restarted") {
        stepState = initStepState(progress);
        vehicleParts.length = 0;
        closingVehicleParts.length = 0;
        observedVinParts.length = 0;
        receiptParts.length = 0;
        phase = progress.phase;
        continue;
      }

      if (midExpiry === "expired-second") {
        const packed = yield* flushAndPack();

        return ChunkRunOutcome.Failed({
          cursor: packed.envelope,
          reason: `Census lifetime expired a second time in the same attempt for ${progress.source} (${progress.runId}).`,
          outcomes: [],
          diagnostics: buildDiagnostics(),
        });
      }

      if (stepState.waiting.length === 0 && !enqueueClosingIfNeeded()) {
        phase = "complete";
        break;
      }

      const nextPage = stepState.waiting.shift();

      if (nextPage === undefined) break;

      if (stepState.doneKeySet.has(nextPage.key)) continue;

      if (
        nextPage.yardCode !== undefined &&
        (stepState.transportBlockedYards.some((entry) => entry.yardCode === nextPage.yardCode) ||
          stepState.guardFailures.some((entry) => entry.yardCode === nextPage.yardCode))
      ) {
        stepState.doneKeySet.add(nextPage.key);
        continue;
      }

      if (phase === "opening") phase = "crawling";

      const directive = yield* executeSinglePageStep({
        definition: input.definition,
        page: nextPage,
        state: stepState,
        limits,
        transports: input.transports,
        session: transportSession,
        now,
        sleep,
        emitWarning,
      });

      if (directive.kind !== "next") {
        const packed = yield* flushAndPack();

        if (directive.kind === "continue-chunk") {
          return ChunkRunOutcome.Continue({
            cursor: packed.envelope,
            diagnostics: buildDiagnostics(),
          });
        }

        if (directive.kind === "defer") {
          return ChunkRunOutcome.Defer({
            cursor: packed.envelope,
            deferMs: directive.deferMs,
            reason: directive.reason,
            diagnostics: buildDiagnostics(),
          });
        }

        if (directive.kind === "retry-later") {
          return ChunkRunOutcome.RetryLater({
            cursor: packed.envelope,
            retryAfterMs: directive.retryAfterMs,
            reason: directive.reason,
            outcomes: [],
            diagnostics: buildDiagnostics(),
          });
        }

        return ChunkRunOutcome.Failed({
          cursor: packed.envelope,
          reason: directive.reason,
          outcomes: [],
          diagnostics: buildDiagnostics(),
        });
      }

      if (stepState.stagedOpeningVehicles.length >= ENGINE_LIMITS.maxVehiclesPerPart) {
        yield* flushStaged();
      }
    }

    if (stepState.waiting.length === 0 && phase !== "complete" && !enqueueClosingIfNeeded()) {
      phase = "complete";
    }

    yield* flushStaged();

    if (phase !== "complete") {
      const packed = yield* packProgress(snapshotProgress());

      return ChunkRunOutcome.Continue({ cursor: packed.envelope, diagnostics: buildDiagnostics() });
    }

    const finalized = yield* finalizeRunYards({
      pagination: input.definition.pagination,
      yards: resolveAllYards(input.definition, stepState.discoveredYards),
      openingEntries: yield* readAllVehicles(input.partStore, vehicleParts),
      closingEntries: yield* readAllVehicles(input.partStore, closingVehicleParts),
      closingCandidates: stepState.closingCandidates,
      yardStats: stepState.yardStats,
      unreadableSlices: stepState.unreadableSlices,
      enrichmentDiscrepancies: stepState.enrichmentDiscrepancies,
      guardFailures: stepState.guardFailures,
      transportBlockedYards: stepState.transportBlockedYards,
      priorState: input.priorState,
      partStore: input.partStore,
      scope,
      partOrdinalBase: vehicleParts.length,
    });

    waitingForVinCount = finalized.waitingForVinCount;
    enrichmentOnlyDroppedCount = finalized.enrichmentOnlyDroppedCount;
    confirmedFromPriorRoster = finalized.confirmedFromPriorRoster;
    conflictCount = finalized.conflictCount;

    const acceptedCount = finalized.outcomes.filter((outcome) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(outcome),
    ).length;

    const keptYards = finalized.outcomes.flatMap((outcome) =>
      VerifiedYardOutcomes.$is("KeptYard")(outcome) ? [outcome] : [],
    );

    if (acceptedCount === 0 && keptYards.length > 0) {
      const retryCursor = yield* packProgress(buildFreshProgress(progress.restartsThisAttempt));

      if (keptYards.every((kept) => isTransientKeptReason(kept.reason))) {
        return ChunkRunOutcome.RetryLater({
          cursor: retryCursor.envelope,
          retryAfterMs: computeDeferredCooldownMs(null, limits),
          reason: `All ${keptYards.length} yard(s) kept due to transient drift or transport block; retrying later today.`,
          outcomes: finalized.outcomes,
          diagnostics: buildDiagnostics(),
        });
      }

      return ChunkRunOutcome.Failed({
        cursor: retryCursor.envelope,
        reason: `Zero accepted yards after validation (${keptYards.map((yard) => `${yard.code}:${yard.reason}`).join(", ")}).`,
        outcomes: finalized.outcomes,
        diagnostics: buildDiagnostics(),
      });
    }

    const packed = yield* packProgress(snapshotProgress(finalized.finalVehicleParts));

    return ChunkRunOutcome.Complete({
      cursor: packed.envelope,
      outcomes: finalized.outcomes,
      vehicleParts: finalized.finalVehicleParts,
      observedVinParts,
      receiptParts,
      counts: stepState.counts,
      diagnostics: buildDiagnostics(),
    });
  });
}
