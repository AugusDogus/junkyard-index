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
  PriorRunSnapshot,
  SourceDefinition,
  YardOutcome,
} from "./public.ts";
import { selectClosingPagesForYards } from "./runner-closing.ts";
import { finalizeRunYards } from "./runner-finalize.ts";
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
  readonly cursorExceededSoftLimit: boolean;
  readonly pagesExecutedThisChunk: number;
  readonly yardsMissingPriorCarList: readonly string[];
  readonly waitingForVinCount: number;
  readonly enrichmentOnlyDroppedCount: number;
  readonly confirmedFromPriorRoster: number;
  readonly conflictCount: number;
}

export function emptyDiagnostics(overrides?: Partial<EngineDiagnostics>): EngineDiagnostics {
  return {
    warnings: [],
    restartedFromExpiry: false,
    cachedEmptyRetries: 0,
    cachedEmptyPreserved: 0,
    rejectedDetails: [],
    cursorExceededSoftLimit: false,
    pagesExecutedThisChunk: 0,
    yardsMissingPriorCarList: [],
    waitingForVinCount: 0,
    enrichmentOnlyDroppedCount: 0,
    confirmedFromPriorRoster: 0,
    conflictCount: 0,
    ...overrides,
  };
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

const TRANSIENT_KEPT = new Set<KeptYardReason>([
  "second-read-drift",
  "transport-blocked",
  "unreadable-opening",
  "empty-closing-unconfirmed",
]);

function readAllVehicles(store: EnginePartStore, parts: readonly VehiclePartRef[]) {
  return Effect.gen(function* () {
    const all: StagedVehicleEntry[] = [];

    for (const ref of parts) {
      for (const e of yield* EngineProgress.readVehiclePart(store, ref)) all.push(e);
    }

    return all;
  });
}

function flushBatched<T, TRef>(
  items: T[],
  batchSize: number,
  target: TRef[],
  write: (ordinal: number, batch: readonly T[]) => Effect.Effect<TRef, PartStoreError>,
) {
  return Effect.gen(function* () {
    for (let i = 0; i < items.length; i += batchSize) {
      target.push(yield* write(target.length, items.slice(i, i + batchSize)));
    }

    items.length = 0;
  });
}

function toStepState<TState extends JsonValue | undefined>(
  b: EngineProgressV1<TState>,
): ChunkStepState<TState> {
  return {
    waiting: [...b.waiting],
    doneKeySet: new Set(b.doneKeys),
    pageAttempts: { ...b.pageAttempts },
    closingCandidates: [...b.closingCandidates],
    closingFailedPageKeys: new Set(b.closingFailedPageKeys),
    partRecords: b.partRecords.map((r) => ({ ...r })),
    badRows: [...(b.badRows ?? [])],
    enrichmentDiscrepancies: [...b.enrichmentDiscrepancies],
    closingEnrichmentDiscrepancies: [...b.closingEnrichmentDiscrepancies],
    guardFailures: [...b.guardFailures],
    transportBlockedYards: [...b.transportBlockedYards],
    discoveredYards: [...b.discoveredYards],
    stagedOpeningVehicles: [],
    stagedClosingVehicles: [],
    stagedObservedVins: [],
    stagedReceipts: [],
    vehicleParts: [...b.vehicleParts],
    closingVehicleParts: [...b.closingVehicleParts],
    observedVinParts: [...b.observedVinParts],
    receiptParts: [...b.receiptParts],
    seenOpeningVinsByYard: new Map(),
    seenOpeningVinsByYardPart: new Map(),
    rejectedDetails: [],
    counts: { ...b.counts },
    sourceClaimedTotal: b.sourceClaimedTotal,
    closingSourceClaimedTotal: b.closingSourceClaimedTotal ?? null,
    // SAFETY: b.sourceState was initialized from TState.
    sourceState: b.sourceState as TState,
    cachedEmptyRetries: 0,
    cachedEmptyPreserved: 0,
    pagesExecutedThisChunk: 0,
  };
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

    const emitWarning = (w: string) => {
      warnings.push(w);
      input.onWarning?.(w);
    };

    let restartedFromExpiry = false;
    let cursorExceededSoftLimit = false;

    const freshProgress = (
      restartsThisAttempt: number,
      keep?: {
        readonly startedAt: number;
        readonly lifetimeExpiresAt: number;
        readonly retryLaterCount: number;
      },
    ): EngineProgressV1<TState> => {
      const started = input.definition.start(input.priorState);
      const startedAt = keep?.startedAt ?? now();

      return {
        version: 1,
        ...scope,
        startedAt,
        lifetimeExpiresAt: keep?.lifetimeExpiresAt ?? startedAt + limits.censusLifetimeMs,
        restartsThisAttempt,
        retryLaterCount: keep?.retryLaterCount ?? 0,
        phase: "opening",
        waiting: [...started.pages],
        doneKeys: [],
        pageAttempts: {},
        closingCandidates: [],
        closingFailedPageKeys: [],
        counts: EngineProgress.emptyCounts(),
        sourceClaimedTotal: null,
        closingSourceClaimedTotal: null,
        partRecords: [],
        badRows: [],
        enrichmentDiscrepancies: [],
        closingEnrichmentDiscrepancies: [],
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

    const pack = (target: EngineProgressV1<TState>) =>
      EngineProgress.packCursor(target, input.partStore, {
        warnBytes: input.cursorWarnBytes,
        softLimitBytes: input.cursorSoftLimitBytes,
        onWarning: emitWarning,
      }).pipe(
        Effect.tap((p) =>
          Effect.sync(() => {
            if (p.exceededSoftLimit) cursorExceededSoftLimit = true;
          }),
        ),
        Effect.map((p) => p.envelope),
      );

    let progress: EngineProgressV1<TState>;

    if (input.cursor === null) {
      progress = freshProgress(0);
    } else {
      const unpacked = yield* EngineProgress.unpackCursor(input.cursor, input.partStore, {
        source: input.definition.source,
        runId: input.runId,
      });

      if (unpacked.day !== input.day || input.cursor.day !== input.day) {
        emitWarning(
          `Cursor from day ${unpacked.day} discarded on day ${input.day}; restarting fresh from page 1.`,
        );
        progress = freshProgress(0);
      } else {
        // SAFETY: sourceState was serialized from this SourceDefinition's TState.
        progress = { ...unpacked, sourceState: unpacked.sourceState as TState };
      }
    }

    const checkLifetime = (): "ok" | "restarted" | "expired-second" => {
      const t = now();

      if (t < progress.lifetimeExpiresAt && t >= progress.startedAt) return "ok";

      if (progress.restartsThisAttempt < limits.maxInAttemptRestarts) {
        restartedFromExpiry = true;
        emitWarning(`Census lifetime expired for ${progress.source}; restarting from page 1.`);
        progress = freshProgress(progress.restartsThisAttempt + 1);

        return "restarted";
      }

      return "expired-second";
    };

    const initialExpiry = checkLifetime();
    let state = toStepState(progress);
    let phase = progress.phase;

    const diag = (rec?: Partial<EngineDiagnostics>) =>
      emptyDiagnostics({
        warnings,
        restartedFromExpiry,
        cachedEmptyRetries: state.cachedEmptyRetries,
        cachedEmptyPreserved: state.cachedEmptyPreserved,
        rejectedDetails: state.rejectedDetails,
        cursorExceededSoftLimit,
        pagesExecutedThisChunk: state.pagesExecutedThisChunk,
        ...rec,
      });

    const failSecondExpiry = (cursor: EngineCursorEnvelope) =>
      ChunkRunOutcome.Failed({
        cursor,
        reason: `Census lifetime expired a second time for ${progress.source}.`,
        outcomes: [],
        diagnostics: diag(),
      });

    if (initialExpiry === "expired-second") return failSecondExpiry(yield* pack(progress));

    for (const entry of yield* readAllVehicles(input.partStore, state.vehicleParts)) {
      const vin = entry.vehicle.vin.toUpperCase();
      const set = state.seenOpeningVinsByYard.get(entry.vehicle.locationCode) ?? new Set<string>();
      set.add(vin);
      state.seenOpeningVinsByYard.set(entry.vehicle.locationCode, set);
      const pk = `${entry.vehicle.locationCode}::${entry.partKey.toLowerCase()}`;
      const pSet = state.seenOpeningVinsByYardPart.get(pk) ?? new Set<string>();
      pSet.add(vin);
      state.seenOpeningVinsByYardPart.set(pk, pSet);
    }

    for (const ref of state.observedVinParts) {
      for (const obs of yield* EngineProgress.readObservedVinPart(input.partStore, ref)) {
        if (!obs.accepted || obs.partKey === undefined || obs.partKey === null) continue;
        const pk = `${obs.yardCode}::${obs.partKey.toLowerCase()}`;
        const pSet = state.seenOpeningVinsByYardPart.get(pk) ?? new Set<string>();
        pSet.add(obs.vin.toUpperCase());
        state.seenOpeningVinsByYardPart.set(pk, pSet);
      }
    }

    const flushStaged = () =>
      Effect.gen(function* () {
        yield* flushBatched(
          state.stagedOpeningVehicles,
          ENGINE_LIMITS.maxVehiclesPerPart,
          state.vehicleParts,
          (o, b) => EngineProgress.writeVehiclePart(input.partStore, scope, o, b, "opening"),
        );
        yield* flushBatched(
          state.stagedClosingVehicles,
          ENGINE_LIMITS.maxVehiclesPerPart,
          state.closingVehicleParts,
          (o, b) => EngineProgress.writeVehiclePart(input.partStore, scope, o, b, "closing"),
        );
        yield* flushBatched(
          state.stagedObservedVins,
          Number.MAX_SAFE_INTEGER,
          state.observedVinParts,
          (o, b) => EngineProgress.writeObservedVinPart(input.partStore, scope, o, b),
        );
        yield* flushBatched(
          state.stagedReceipts,
          ENGINE_LIMITS.maxReceiptsPerPart,
          state.receiptParts,
          (o, b) => EngineProgress.writeReceiptPart(input.partStore, scope, o, b),
        );
      });

    const snapshot = (
      vehicleParts: readonly VehiclePartRef[] = state.vehicleParts,
      retryLaterCount = progress.retryLaterCount,
    ): EngineProgressV1<TState> => ({
      ...progress,
      retryLaterCount,
      phase,
      waiting: state.waiting,
      doneKeys: [...state.doneKeySet],
      pageAttempts: state.pageAttempts,
      closingCandidates: state.closingCandidates,
      closingFailedPageKeys: [...state.closingFailedPageKeys],
      counts: state.counts,
      sourceClaimedTotal: state.sourceClaimedTotal,
      closingSourceClaimedTotal: state.closingSourceClaimedTotal,
      partRecords: state.partRecords,
      badRows: state.badRows,
      enrichmentDiscrepancies: state.enrichmentDiscrepancies,
      closingEnrichmentDiscrepancies: state.closingEnrichmentDiscrepancies,
      guardFailures: state.guardFailures,
      transportBlockedYards: state.transportBlockedYards,
      discoveredYards: state.discoveredYards,
      vehicleParts,
      closingVehicleParts: state.closingVehicleParts,
      observedVinParts: state.observedVinParts,
      receiptParts: state.receiptParts,
      sourceState: state.sourceState,
    });

    const flushAndPack = (retryLaterCount?: number) =>
      flushStaged().pipe(
        Effect.andThen(Effect.suspend(() => pack(snapshot(state.vehicleParts, retryLaterCount)))),
      );

    const enqueueClosing = (): boolean => {
      if (phase === "closing" || phase === "complete") return false;

      const closing = selectClosingPagesForYards({
        pagination: input.definition.pagination,
        yards: resolveAllYards(input.definition, state.discoveredYards),
        closingCandidates: state.closingCandidates,
        partRecords: state.partRecords,
        transportBlockedYards: state.transportBlockedYards,
        guardFailures: state.guardFailures,
        doneKeySet: state.doneKeySet,
      });

      if (closing.length === 0) return false;

      state.waiting.push(...closing);
      phase = "closing";

      return true;
    };

    const session = createChunkTransportSession(now());

    while (state.pagesExecutedThisChunk < limits.maxPagesPerChunk) {
      const midExpiry = checkLifetime();

      if (midExpiry === "restarted") {
        state = toStepState(progress);
        phase = progress.phase;
        continue;
      }

      if (midExpiry === "expired-second") return failSecondExpiry(yield* flushAndPack());

      if (state.waiting.length === 0 && !enqueueClosing()) {
        phase = "complete";
        break;
      }

      const nextPage = state.waiting.shift();

      if (nextPage === undefined) break;

      if (state.doneKeySet.has(nextPage.key)) continue;

      if (
        nextPage.yardCode !== undefined &&
        (state.transportBlockedYards.some((e) => e.yardCode === nextPage.yardCode) ||
          state.guardFailures.some((e) => e.yardCode === nextPage.yardCode))
      ) {
        state.doneKeySet.add(nextPage.key);
        continue;
      }

      if (phase === "opening") phase = "crawling";

      const d = yield* executeSinglePageStep({
        definition: input.definition,
        page: nextPage,
        state,
        limits,
        transports: input.transports,
        session,
        priorRun: input.priorState,
        now,
        sleep,
        emitWarning,
      });

      if (d.kind === "continue-chunk") {
        return ChunkRunOutcome.Continue({ cursor: yield* flushAndPack(), diagnostics: diag() });
      }

      if (d.kind === "defer") {
        return ChunkRunOutcome.Defer({
          cursor: yield* flushAndPack(),
          deferMs: d.deferMs,
          reason: d.reason,
          diagnostics: diag(),
        });
      }

      if (d.kind === "retry-later") {
        const nextRetries = progress.retryLaterCount + 1;
        const cursor = yield* flushAndPack(nextRetries);

        return nextRetries >= limits.maxRetryLaterAttempts
          ? ChunkRunOutcome.Failed({
              cursor,
              reason: `Exhausted ${limits.maxRetryLaterAttempts} retry-later attempts: ${d.reason}`,
              outcomes: [],
              diagnostics: diag(),
            })
          : ChunkRunOutcome.RetryLater({
              cursor,
              retryAfterMs: d.retryAfterMs,
              reason: d.reason,
              outcomes: [],
              diagnostics: diag(),
            });
      }

      if (d.kind === "failed") {
        return ChunkRunOutcome.Failed({
          cursor: yield* flushAndPack(),
          reason: d.reason,
          outcomes: [],
          diagnostics: diag(),
        });
      }

      if (state.stagedOpeningVehicles.length >= ENGINE_LIMITS.maxVehiclesPerPart)
        yield* flushStaged();
    }

    if (state.waiting.length === 0 && phase !== "complete" && !enqueueClosing()) phase = "complete";
    yield* flushStaged();

    if (phase !== "complete") {
      return ChunkRunOutcome.Continue({ cursor: yield* pack(snapshot()), diagnostics: diag() });
    }

    const allYards = resolveAllYards(input.definition, state.discoveredYards);

    if (allYards.length === 0) {
      const cursor = yield* pack(
        freshProgress(progress.restartsThisAttempt, {
          startedAt: progress.startedAt,
          lifetimeExpiresAt: progress.lifetimeExpiresAt,
          retryLaterCount: progress.retryLaterCount + 1,
        }),
      );

      return ChunkRunOutcome.Failed({
        cursor,
        reason: `Source ${input.definition.source} discovered zero yards.`,
        outcomes: [],
        diagnostics: diag(),
      });
    }

    const finalized = yield* finalizeRunYards({
      pagination: input.definition.pagination,
      yards: allYards,
      openingEntries: yield* readAllVehicles(input.partStore, state.vehicleParts),
      closingEntries: yield* readAllVehicles(input.partStore, state.closingVehicleParts),
      stepState: state,
      priorState: input.priorState,
      partStore: input.partStore,
      scope,
    });

    if (finalized.yardsMissingPriorCarList.length > 0) {
      emitWarning(
        `Prior car list missing for yard(s) ${finalized.yardsMissingPriorCarList.join(", ")}; nothing can be proved gone.`,
      );
    }

    const finalDiag = diag(finalized);
    const accepted = finalized.outcomes.filter((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o));

    const kept = finalized.outcomes.flatMap((o) =>
      VerifiedYardOutcomes.$is("KeptYard")(o) ? [o] : [],
    );

    if (accepted.length === 0 && kept.length > 0) {
      const nextRetries = progress.retryLaterCount + 1;

      const cursor = yield* pack(
        freshProgress(progress.restartsThisAttempt, {
          startedAt: progress.startedAt,
          lifetimeExpiresAt: progress.lifetimeExpiresAt,
          retryLaterCount: nextRetries,
        }),
      );

      return kept.every((k) => TRANSIENT_KEPT.has(k.reason)) &&
        nextRetries < limits.maxRetryLaterAttempts
        ? ChunkRunOutcome.RetryLater({
            cursor,
            retryAfterMs: computeDeferredCooldownMs(null, limits),
            reason: `All ${kept.length} yard(s) kept due to transient drift or transport block; retrying later today.`,
            outcomes: finalized.outcomes,
            diagnostics: finalDiag,
          })
        : ChunkRunOutcome.Failed({
            cursor,
            reason: `Zero accepted yards (${kept.map((y) => `${y.code}:${y.reason}`).join(", ")}).`,
            outcomes: finalized.outcomes,
            diagnostics: finalDiag,
          });
    }

    return ChunkRunOutcome.Complete({
      cursor: yield* pack(snapshot(finalized.finalVehicleParts)),
      outcomes: finalized.outcomes,
      vehicleParts: finalized.finalVehicleParts,
      observedVinParts: state.observedVinParts,
      receiptParts: state.receiptParts,
      counts: state.counts,
      diagnostics: finalDiag,
    });
  });
}
