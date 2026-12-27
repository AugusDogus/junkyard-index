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
  type PageStepDirective,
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
  readonly cursorExceededSoftLimit: boolean;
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

const TRANSIENT_KEPT_REASONS = new Set<KeptYardReason>([
  "second-read-drift",
  "transport-blocked",
  "unreadable-opening",
  "empty-closing-unconfirmed",
]);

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

function createStepState<TState extends JsonValue | undefined>(
  base: EngineProgressV1<TState>,
): ChunkStepState<TState> {
  return {
    waiting: [...base.waiting],
    doneKeySet: new Set(base.doneKeys),
    closingCandidates: [...base.closingCandidates],
    closingFailedPageKeys: new Set(base.closingFailedPageKeys),
    yardStats: [...base.yardStats],
    sliceObservations: [...base.sliceObservations],
    unreadableSlices: [...base.unreadableSlices],
    enrichmentDiscrepancies: [...base.enrichmentDiscrepancies],
    guardFailures: [...base.guardFailures],
    transportBlockedYards: [...base.transportBlockedYards],
    discoveredYards: [...base.discoveredYards],
    stagedOpeningVehicles: [],
    stagedClosingVehicles: [],
    stagedObservedVins: [],
    stagedReceipts: [],
    vehicleParts: [...base.vehicleParts],
    closingVehicleParts: [...base.closingVehicleParts],
    observedVinParts: [...base.observedVinParts],
    receiptParts: [...base.receiptParts],
    seenOpeningVinsByYard: new Map(),
    rejectedDetails: [],
    counts: { ...base.counts },
    // SAFETY: base.sourceState is initialized from TState.
    sourceState: base.sourceState as TState,
    cachedEmptyRetries: 0,
    cachedEmptyPreserved: 0,
    pagesExecutedThisChunk: 0,
  };
}

function outcomeFromDirective(
  directive: Exclude<PageStepDirective, { readonly kind: "next" }>,
  cursor: EngineCursorEnvelope,
  diagnostics: EngineDiagnostics,
): ChunkRunOutcome {
  if (directive.kind === "continue-chunk") return ChunkRunOutcome.Continue({ cursor, diagnostics });

  if (directive.kind === "defer") {
    return ChunkRunOutcome.Defer({
      cursor,
      deferMs: directive.deferMs,
      reason: directive.reason,
      diagnostics,
    });
  }

  if (directive.kind === "retry-later") {
    return ChunkRunOutcome.RetryLater({
      cursor,
      retryAfterMs: directive.retryAfterMs,
      reason: directive.reason,
      outcomes: [],
      diagnostics,
    });
  }

  return ChunkRunOutcome.Failed({ cursor, reason: directive.reason, outcomes: [], diagnostics });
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
    let cursorExceededSoftLimit = false;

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
        closingFailedPageKeys: [],
        counts: EngineProgress.emptyCounts(),
        yardStats: [],
        sliceObservations: [],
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
            if (packed.exceededSoftLimit) cursorExceededSoftLimit = true;
          }),
        ),
      );

    let progress: EngineProgressV1<TState> =
      input.cursor === null
        ? buildFreshProgress(0)
        : yield* EngineProgress.unpackCursor(input.cursor, input.partStore, {
            source: input.definition.source,
            runId: input.runId,
          }).pipe(
            Effect.map((unpacked) => ({
              ...unpacked,
              // SAFETY: sourceState was serialized from this SourceDefinition's TState.
              sourceState: unpacked.sourceState as TState,
            })),
          );

    const checkLifetime = (): "ok" | "restarted" | "expired-second" => {
      const t = now();

      if (t < progress.lifetimeExpiresAt && t >= progress.startedAt) return "ok";

      if (progress.restartsThisAttempt < limits.maxInAttemptRestarts) {
        restartedFromExpiry = true;
        emitWarning(
          `Census lifetime expired for ${progress.source} (${progress.runId}); restarting cleanly from page 1.`,
        );
        progress = buildFreshProgress(progress.restartsThisAttempt + 1);

        return "restarted";
      }

      return "expired-second";
    };

    const initialExpiry = checkLifetime();
    let stepState = createStepState(progress);
    let phase = progress.phase;

    const buildDiagnostics = (reconciled?: {
      readonly waitingForVinCount: number;
      readonly enrichmentOnlyDroppedCount: number;
      readonly confirmedFromPriorRoster: number;
      readonly conflictCount: number;
    }): EngineDiagnostics => ({
      warnings,
      restartedFromExpiry,
      cachedEmptyRetries: stepState.cachedEmptyRetries,
      cachedEmptyPreserved: stepState.cachedEmptyPreserved,
      rejectedDetails: stepState.rejectedDetails,
      cursorExceededSoftLimit,
      pagesExecutedThisChunk: stepState.pagesExecutedThisChunk,
      waitingForVinCount: reconciled?.waitingForVinCount ?? 0,
      enrichmentOnlyDroppedCount: reconciled?.enrichmentOnlyDroppedCount ?? 0,
      confirmedFromPriorRoster: reconciled?.confirmedFromPriorRoster ?? 0,
      conflictCount: reconciled?.conflictCount ?? 0,
    });

    const failSecondExpiry = (cursor: EngineCursorEnvelope) =>
      ChunkRunOutcome.Failed({
        cursor,
        reason: `Census lifetime expired a second time in the same attempt for ${progress.source}.`,
        outcomes: [],
        diagnostics: buildDiagnostics(),
      });

    if (initialExpiry === "expired-second") {
      return failSecondExpiry((yield* packProgress(progress)).envelope);
    }

    if (stepState.vehicleParts.length > 0) {
      for (const entry of yield* readAllVehicles(input.partStore, stepState.vehicleParts)) {
        let set = stepState.seenOpeningVinsByYard.get(entry.vehicle.locationCode);

        if (set === undefined) {
          set = new Set();
          stepState.seenOpeningVinsByYard.set(entry.vehicle.locationCode, set);
        }

        set.add(entry.vehicle.vin.toUpperCase());
      }
    }

    const flushStaged = () =>
      Effect.gen(function* () {
        yield* flushBatched(
          stepState.stagedOpeningVehicles,
          ENGINE_LIMITS.maxVehiclesPerPart,
          stepState.vehicleParts,
          (ord, b) => EngineProgress.writeVehiclePart(input.partStore, scope, ord, b, "opening"),
        );

        yield* flushBatched(
          stepState.stagedClosingVehicles,
          ENGINE_LIMITS.maxVehiclesPerPart,
          stepState.closingVehicleParts,
          (ord, b) => EngineProgress.writeVehiclePart(input.partStore, scope, ord, b, "closing"),
        );

        yield* flushBatched(
          stepState.stagedObservedVins,
          Number.MAX_SAFE_INTEGER,
          stepState.observedVinParts,
          (ord, b) => EngineProgress.writeObservedVinPart(input.partStore, scope, ord, b),
        );

        yield* flushBatched(
          stepState.stagedReceipts,
          ENGINE_LIMITS.maxReceiptsPerPart,
          stepState.receiptParts,
          (ord, b) => EngineProgress.writeReceiptPart(input.partStore, scope, ord, b),
        );
      });

    const snapshotProgress = (
      overrideVehicleParts?: readonly VehiclePartRef[],
    ): EngineProgressV1<TState> => ({
      ...progress,
      phase,
      waiting: stepState.waiting,
      doneKeys: [...stepState.doneKeySet],
      closingCandidates: stepState.closingCandidates,
      closingFailedPageKeys: [...stepState.closingFailedPageKeys],
      counts: stepState.counts,
      yardStats: stepState.yardStats,
      sliceObservations: stepState.sliceObservations,
      unreadableSlices: stepState.unreadableSlices,
      enrichmentDiscrepancies: stepState.enrichmentDiscrepancies,
      guardFailures: stepState.guardFailures,
      transportBlockedYards: stepState.transportBlockedYards,
      discoveredYards: stepState.discoveredYards,
      vehicleParts: overrideVehicleParts ?? stepState.vehicleParts,
      closingVehicleParts: stepState.closingVehicleParts,
      observedVinParts: stepState.observedVinParts,
      receiptParts: stepState.receiptParts,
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
        stepState = createStepState(progress);
        phase = progress.phase;
        continue;
      }

      if (midExpiry === "expired-second") return failSecondExpiry((yield* flushAndPack()).envelope);

      if (stepState.waiting.length === 0 && !enqueueClosingIfNeeded()) {
        phase = "complete";
        break;
      }

      const nextPage = stepState.waiting.shift();

      if (nextPage === undefined) break;

      if (stepState.doneKeySet.has(nextPage.key)) continue;

      if (
        nextPage.yardCode !== undefined &&
        (stepState.transportBlockedYards.some((e) => e.yardCode === nextPage.yardCode) ||
          stepState.guardFailures.some((e) => e.yardCode === nextPage.yardCode))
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
        return outcomeFromDirective(
          directive,
          (yield* flushAndPack()).envelope,
          buildDiagnostics(),
        );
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
      return ChunkRunOutcome.Continue({
        cursor: (yield* packProgress(snapshotProgress())).envelope,
        diagnostics: buildDiagnostics(),
      });
    }

    const finalized = yield* finalizeRunYards({
      pagination: input.definition.pagination,
      yards: resolveAllYards(input.definition, stepState.discoveredYards),
      openingEntries: yield* readAllVehicles(input.partStore, stepState.vehicleParts),
      closingEntries: yield* readAllVehicles(input.partStore, stepState.closingVehicleParts),
      stepState,
      priorState: input.priorState,
      partStore: input.partStore,
      scope,
    });

    const diagnostics = buildDiagnostics(finalized);

    const acceptedCount = finalized.outcomes.filter((o) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(o),
    ).length;

    const keptYards = finalized.outcomes.flatMap((o) =>
      VerifiedYardOutcomes.$is("KeptYard")(o) ? [o] : [],
    );

    if (acceptedCount === 0 && keptYards.length > 0) {
      const retryCursor = yield* packProgress(buildFreshProgress(progress.restartsThisAttempt));

      if (keptYards.every((kept) => TRANSIENT_KEPT_REASONS.has(kept.reason))) {
        return ChunkRunOutcome.RetryLater({
          cursor: retryCursor.envelope,
          retryAfterMs: computeDeferredCooldownMs(null, limits),
          reason: `All ${keptYards.length} yard(s) kept due to transient drift or transport block; retrying later today.`,
          outcomes: finalized.outcomes,
          diagnostics,
        });
      }

      return ChunkRunOutcome.Failed({
        cursor: retryCursor.envelope,
        reason: `Zero accepted yards (${keptYards.map((y) => `${y.code}:${y.reason}`).join(", ")}).`,
        outcomes: finalized.outcomes,
        diagnostics,
      });
    }

    const packed = yield* packProgress(snapshotProgress(finalized.finalVehicleParts));

    return ChunkRunOutcome.Complete({
      cursor: packed.envelope,
      outcomes: finalized.outcomes,
      vehicleParts: finalized.finalVehicleParts,
      observedVinParts: stepState.observedVinParts,
      receiptParts: stepState.receiptParts,
      counts: stepState.counts,
      diagnostics,
    });
  });
}
