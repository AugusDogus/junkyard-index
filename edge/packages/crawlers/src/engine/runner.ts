import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { Data, Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { contactChecks, type ContactCheck } from "./contacts.ts";
import { ENGINE_LIMITS, EngineLimits, type LimitOverrideError } from "./limits.ts";
import type { EnginePhotoMirror } from "./photo-mirror.ts";
import {
  EngineProgress,
  type EngineCounts,
  type EngineCursorEnvelope,
  type EnginePartStore,
  type EngineProgressV1,
  type PartStoreError,
  type RunKeyScope,
  type VehiclePartRef,
} from "./progress.ts";
import type {
  IngestionDay,
  JsonValue,
  KeptYard,
  KeptYardReason,
  PriorRunSnapshot,
  SourceDefinition,
  YardOutcome,
} from "./public.ts";
import { finalizeRunYards } from "./runner-finalize.ts";
import { drainPendingPhotoMirrors, flushPhotoDiagnosticWarnings } from "./runner-photos.ts";
import {
  executeSinglePageStep,
  mergeSyntheticFacts,
  realVinIdentity,
  resolveAllYards,
  syntheticFacts,
  type ChunkStepState,
  type RejectedVehicleDiagnostic,
} from "./runner-step.ts";
import {
  computeDeferredCooldownMs,
  createChunkTransportSession,
  type TransportRegistry,
} from "./transport.ts";

export type { PriorRunSnapshot, RejectedVehicleDiagnostic };

export const isAcceptedYard = VerifiedYardOutcomes.$is("AcceptedYard");

export const isKeptYard = VerifiedYardOutcomes.$is("KeptYard");

export interface EngineDiagnostics {
  readonly warnings: readonly string[];
  readonly restartedFromExpiry: boolean;
  readonly rejectedDetails: readonly RejectedVehicleDiagnostic[];
  readonly cursorExceededSoftLimit: boolean;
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
    readonly httpStatus?: number | undefined;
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
    readonly counts: EngineCounts;
    readonly contactChecks: readonly ContactCheck[];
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
  readonly photoMirror?: EnginePhotoMirror | undefined;
  readonly maxCarryoverDays?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Effect.Effect<void>) | undefined;
  readonly onWarning?: ((warning: string) => void) | undefined;
  readonly cursorWarnBytes?: number | undefined;
  readonly cursorSoftLimitBytes?: number | undefined;
}

const UTC_DAY_MS = 86_400_000;

function utcCalendarDayDiff(earlierDay: IngestionDay, laterDay: IngestionDay): number {
  return Math.round(
    (Date.parse(`${laterDay}T00:00:00.000Z`) - Date.parse(`${earlierDay}T00:00:00.000Z`)) /
      UTC_DAY_MS,
  );
}

const TRANSIENT_KEPT = new Set<KeptYardReason>(["transport-blocked"]);

const readAllVehicles = (store: EnginePartStore, parts: readonly VehiclePartRef[]) =>
  Effect.forEach(parts, (ref) => EngineProgress.readVehiclePart(store, ref)).pipe(
    Effect.map((lists) => lists.flat()),
  );

function toStepState<TState extends JsonValue | undefined>(
  b: EngineProgressV1<TState>,
): ChunkStepState<TState> {
  return {
    waiting: [...b.waiting],
    doneKeySet: new Set(b.doneKeys),
    pageAttempts: { ...b.pageAttempts },
    originChallengeDeferrals: { ...(b.originChallengeDeferrals ?? {}) },
    partRecords: b.partRecords.map((r) => ({ ...r })),
    badRows: [...b.badRows],
    enrichmentDiscrepancies: [...b.enrichmentDiscrepancies],
    heldYards: [...b.heldYards],
    contactFindings: [...(b.contactFindings ?? [])],
    duplicateYardIds: Object.fromEntries(
      Object.entries(b.duplicateYardIds ?? {}).map(([k, v]) => [k, [...v]]),
    ),
    duplicatesByYard: { ...(b.duplicatesByYard ?? {}) },
    discoveredYards: [...b.discoveredYards],
    stagedVehicles: [],
    pendingPhotoMirrors: [...(b.pendingPhotoMirrors ?? [])],
    vehicleParts: [...b.vehicleParts],
    seenYardVins: new Set(),
    seenCountByYard: new Map(),
    seenPartVins: new Set(),
    seenSyntheticByKey: new Map(),
    seenRealSigsByKey: new Map(),
    rejectedDetails: [],
    photoCheckFailures: new Map(),
    photoMirrorWarnings: new Map(),
    photoCircuitByKey: Object.fromEntries(
      Object.entries(b.photoCircuitByKey ?? {}).map(([k, v]) => [k, { ...v }]),
    ),
    originRequestTimes: Object.fromEntries(
      Object.entries(b.originRequestTimes ?? {}).map(([k, v]) => [k, [...v]]),
    ),
    originConsecutiveRateLimits: { ...(b.originConsecutiveRateLimits ?? {}) },
    counts: { ...b.counts },
    sourceClaimedTotal: b.sourceClaimedTotal,
    // SAFETY: b.sourceState was initialized from TState.
    sourceState: b.sourceState as TState,
    pagesExecutedThisChunk: 0,
    photoMirrorsExecutedThisChunk: 0,
  };
}

const REFUSAL_HTTP_STATUS_RE =
  /\b(?:HTTP\s*[:=]?\s*(403|429)|status(?:\s+code)?\s*[:=]?\s*(403|429)|(403)\s+Forbidden|(429)\s+Too\s+Many\s+Requests)\b/iu;

function extractRefusalHttpStatus(detail: string): "403" | "429" | null {
  const match = REFUSAL_HTTP_STATUS_RE.exec(detail);
  const status = match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4];

  return status === "403" || status === "429" ? status : null;
}

function keptYardFailureLabel(yard: KeptYard): string {
  if (yard.reason === "transport-blocked") {
    const status = extractRefusalHttpStatus(yard.detail);

    if (status !== null) return `${yard.code}:${yard.reason} (HTTP ${status})`;
  }

  return `${yard.code}:${yard.reason}`;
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
    const persistEndToStartPacing = input.definition.site.pacing === "end-to-start";

    const fresh = (
      restartsThisAttempt: number,
      retryLaterCount = 0,
      keepLifetime = false,
      lastRequestFinishedAtByLane?: Readonly<Record<string, number>> | undefined,
      carriedOriginRequestTimes?: Readonly<Record<string, readonly number[]>> | undefined,
    ): EngineProgressV1<TState> => {
      const started = input.definition.start(input.priorState);
      const startedAt = keepLifetime ? progress.startedAt : now();

      const originRequestTimes =
        carriedOriginRequestTimes !== undefined && Object.keys(carriedOriginRequestTimes).length > 0
          ? Object.fromEntries(
              Object.entries(carriedOriginRequestTimes).map(([k, v]) => [k, [...v]]),
            )
          : undefined;

      let base: EngineProgressV1<TState> = {
        version: 1,
        ...scope,
        startedAt,
        lifetimeExpiresAt: keepLifetime
          ? progress.lifetimeExpiresAt
          : startedAt + limits.censusLifetimeMs,
        restartsThisAttempt,
        retryLaterCount,
        waiting: [...started.pages],
        doneKeys: [],
        pageAttempts: {},
        counts: EngineProgress.emptyCounts(),
        sourceClaimedTotal: null,
        partRecords: [],
        badRows: [],
        enrichmentDiscrepancies: [],
        heldYards: [],
        duplicateYardIds: {},
        discoveredYards: [],
        vehicleParts: [],
        sourceState: started.initialState,
      };

      if (
        persistEndToStartPacing &&
        lastRequestFinishedAtByLane !== undefined &&
        Object.keys(lastRequestFinishedAtByLane).length > 0
      ) {
        base = { ...base, lastRequestFinishedAtByLane };
      }

      if (originRequestTimes !== undefined) {
        base = { ...base, originRequestTimes };
      }

      return base;
    };

    const pack = (target: EngineProgressV1<TState>) =>
      EngineProgress.packCursor(target, input.partStore, {
        warnBytes: input.cursorWarnBytes,
        softLimitBytes: input.cursorSoftLimitBytes,
        onWarning: emitWarning,
      }).pipe(
        Effect.tap((p) =>
          Effect.sync(() => void (cursorExceededSoftLimit ||= p.exceededSoftLimit)),
        ),
        Effect.map((p) => p.envelope),
      );

    let progress: EngineProgressV1<TState>;

    if (input.cursor === null) {
      progress = fresh(0);
    } else {
      const unpacked = yield* EngineProgress.unpackCursor(input.cursor, input.partStore, {
        source: input.definition.source,
        runId: input.runId,
      });

      const maxCarryoverDays = Math.max(0, Math.floor(input.maxCarryoverDays ?? 0));
      const dayDiff = utcCalendarDayDiff(unpacked.day, input.day);

      const dayMatches =
        input.cursor.day === unpacked.day && dayDiff >= 0 && dayDiff <= maxCarryoverDays;

      if (!dayMatches) {
        emitWarning(
          `Cursor from day ${unpacked.day} discarded on day ${input.day}; restarting fresh.`,
        );
        progress = fresh(0, 0, false, undefined, unpacked.originRequestTimes);
      } else {
        // SAFETY: sourceState was serialized from this SourceDefinition's TState.
        progress = { ...unpacked, sourceState: unpacked.sourceState as TState };
      }
    }

    const checkLifetime = (
      lastByLane?: Readonly<Record<string, number>> | undefined,
      liveOriginRequestTimes?: Readonly<Record<string, readonly number[]>> | undefined,
    ): "ok" | "restarted" | "expired-second" => {
      const t = now();

      if (t < progress.lifetimeExpiresAt && t >= progress.startedAt) return "ok";

      if (progress.restartsThisAttempt < limits.maxInAttemptRestarts) {
        restartedFromExpiry = true;
        emitWarning(`Census lifetime expired for ${progress.source}; restarting from page 1.`);
        progress = fresh(
          progress.restartsThisAttempt + 1,
          0,
          false,
          persistEndToStartPacing
            ? (lastByLane ?? progress.lastRequestFinishedAtByLane)
            : undefined,
          liveOriginRequestTimes ?? progress.originRequestTimes,
        );

        return "restarted";
      }

      return "expired-second";
    };

    const initialExpiry = checkLifetime();
    let state = toStepState(progress);

    const diag = (): EngineDiagnostics => {
      flushPhotoDiagnosticWarnings(state, emitWarning);

      return {
        warnings,
        restartedFromExpiry,
        rejectedDetails: state.rejectedDetails,
        cursorExceededSoftLimit,
      };
    };

    const fail = (
      cursor: EngineCursorEnvelope | null,
      reason: string,
      outcomes: readonly YardOutcome[] = [],
    ) => ChunkRunOutcome.Failed({ cursor, reason, outcomes, diagnostics: diag() });

    if (initialExpiry === "expired-second")
      return fail(yield* pack(progress), `Census lifetime expired twice for ${progress.source}.`);

    const strictRealVin =
      input.definition.realVinConflictPolicy === "quarantine-on-identity-mismatch" ||
      input.definition.realVinConflictPolicy === "quarantine-on-ymm-mismatch";

    for (const entry of yield* readAllVehicles(input.partStore, state.vehicleParts)) {
      const synthetic = VehicleKey.isSynthetic(entry.vehicle.vin);
      const vin = synthetic ? entry.vehicle.vin : entry.vehicle.vin.toUpperCase();
      const yardVinKey = `${entry.vehicle.locationCode}::${vin}`;

      if (!state.seenYardVins.has(yardVinKey)) {
        state.seenYardVins.add(yardVinKey);
        state.seenCountByYard.set(
          entry.vehicle.locationCode,
          (state.seenCountByYard.get(entry.vehicle.locationCode) ?? 0) + 1,
        );
      }

      state.seenPartVins.add(
        `${entry.vehicle.locationCode}::${entry.partKey.toLowerCase()}::${vin}`,
      );

      if (synthetic && state.duplicateYardIds[yardVinKey] === undefined) {
        const next = syntheticFacts(entry.vehicle);
        const prev = state.seenSyntheticByKey.get(yardVinKey);
        const merged = prev === undefined ? next : mergeSyntheticFacts(prev, next);

        if (merged !== null) state.seenSyntheticByKey.set(yardVinKey, merged);
      } else if (!synthetic && strictRealVin) {
        const sigs = state.seenRealSigsByKey.get(yardVinKey) ?? new Set<string>();
        sigs.add(realVinIdentity(entry.vehicle, input.definition.realVinConflictPolicy).sig);
        state.seenRealSigsByKey.set(yardVinKey, sigs);
      }
    }

    for (const entry of state.pendingPhotoMirrors) {
      const synthetic = VehicleKey.isSynthetic(entry.vehicle.vin);
      const vin = synthetic ? entry.vehicle.vin : entry.vehicle.vin.toUpperCase();
      const yardVinKey = `${entry.vehicle.locationCode}::${vin}`;

      if (!state.seenYardVins.has(yardVinKey)) {
        state.seenYardVins.add(yardVinKey);
        state.seenCountByYard.set(
          entry.vehicle.locationCode,
          (state.seenCountByYard.get(entry.vehicle.locationCode) ?? 0) + 1,
        );
      }

      state.seenPartVins.add(
        `${entry.vehicle.locationCode}::${entry.partKey.toLowerCase()}::${vin}`,
      );

      if (synthetic && state.duplicateYardIds[yardVinKey] === undefined) {
        const next = syntheticFacts(entry.vehicle);
        const prev = state.seenSyntheticByKey.get(yardVinKey);
        const merged = prev === undefined ? next : mergeSyntheticFacts(prev, next);

        if (merged !== null) state.seenSyntheticByKey.set(yardVinKey, merged);
      } else if (!synthetic && strictRealVin) {
        const sigs = state.seenRealSigsByKey.get(yardVinKey) ?? new Set<string>();
        sigs.add(realVinIdentity(entry.vehicle, input.definition.realVinConflictPolicy).sig);
        state.seenRealSigsByKey.set(yardVinKey, sigs);
      }
    }

    const activeScope = (): RunKeyScope => ({
      source: progress.source,
      day: progress.day,
      runId: progress.runId,
    });

    const flushStaged = () =>
      Effect.gen(function* () {
        for (let i = 0; i < state.stagedVehicles.length; i += ENGINE_LIMITS.maxVehiclesPerPart) {
          state.vehicleParts.push(
            yield* EngineProgress.writeVehiclePart(
              input.partStore,
              activeScope(),
              state.vehicleParts.length,
              state.stagedVehicles.slice(i, i + ENGINE_LIMITS.maxVehiclesPerPart),
            ),
          );
        }

        state.stagedVehicles.length = 0;
      });

    const session = createChunkTransportSession(
      now(),
      persistEndToStartPacing ? progress.lastRequestFinishedAtByLane : undefined,
    );

    const serializedLastByLane = (): Readonly<Record<string, number>> | undefined => {
      if (!persistEndToStartPacing || session.lastByLane.size === 0) return undefined;

      const out: Record<string, number> = {};

      for (const [lane, ts] of session.lastByLane) {
        out[lane] = Math.max(0, Math.floor(ts));
      }

      return out;
    };

    const snapshot = (
      vehicleParts: readonly VehiclePartRef[] = state.vehicleParts,
      retryLaterCount = progress.retryLaterCount,
    ): EngineProgressV1<TState> => {
      const {
        pendingPhotoMirrors: _prevPending,
        photoCircuitByKey: _prevCircuit,
        duplicatesByYard: _prevDuplicatesByYard,
        originChallengeDeferrals: _prevOriginChallengeDeferrals,
        lastRequestFinishedAtByLane: _prevLastByLane,
        originRequestTimes: _prevOriginTimes,
        originConsecutiveRateLimits: _prevOriginLimits,
        contactFindings: _prevContactFindings,
        ...baseProgress
      } = progress;

      const hasCircuitState = Object.keys(state.photoCircuitByKey).length > 0;
      const hasDuplicatesByYard = Object.keys(state.duplicatesByYard).length > 0;
      const hasOriginChallengeDeferrals = Object.keys(state.originChallengeDeferrals).length > 0;
      const lastByLane = serializedLastByLane();
      const hasOriginTimes = Object.keys(state.originRequestTimes).length > 0;
      const hasOriginLimits = Object.keys(state.originConsecutiveRateLimits).length > 0;

      let next: EngineProgressV1<TState> = {
        ...baseProgress,
        retryLaterCount,
        waiting: state.waiting,
        doneKeys: [...state.doneKeySet],
        pageAttempts: state.pageAttempts,
        counts: { ...state.counts },
        sourceClaimedTotal: state.sourceClaimedTotal,
        partRecords: state.partRecords,
        badRows: state.badRows,
        enrichmentDiscrepancies: state.enrichmentDiscrepancies,
        heldYards: state.heldYards,
        duplicateYardIds: state.duplicateYardIds,
        discoveredYards: state.discoveredYards,
        vehicleParts,
        sourceState: state.sourceState,
      };

      if (state.contactFindings.length > 0) {
        next = { ...next, contactFindings: state.contactFindings };
      }

      if (state.pendingPhotoMirrors.length > 0) {
        next = { ...next, pendingPhotoMirrors: state.pendingPhotoMirrors };
      }

      if (hasCircuitState) {
        next = { ...next, photoCircuitByKey: state.photoCircuitByKey };
      }

      if (hasDuplicatesByYard) {
        next = { ...next, duplicatesByYard: state.duplicatesByYard };
      }

      if (hasOriginChallengeDeferrals) {
        next = { ...next, originChallengeDeferrals: state.originChallengeDeferrals };
      }

      if (lastByLane !== undefined) {
        next = { ...next, lastRequestFinishedAtByLane: lastByLane };
      }

      if (hasOriginTimes) {
        next = { ...next, originRequestTimes: state.originRequestTimes };
      }

      if (hasOriginLimits) {
        next = { ...next, originConsecutiveRateLimits: state.originConsecutiveRateLimits };
      }

      return next;
    };

    const flushAndPack = (retryLaterCount?: number) =>
      flushStaged().pipe(
        Effect.andThen(Effect.suspend(() => pack(snapshot(state.vehicleParts, retryLaterCount)))),
      );

    const drainPhotos = () =>
      drainPendingPhotoMirrors({
        state,
        limits,
        session,
        photoMirror: input.photoMirror,
        now,
        sleep,
        emitWarning,
      });

    if (state.pendingPhotoMirrors.length > 0) {
      const photoDirective = yield* drainPhotos();

      if (photoDirective === "continue-chunk") {
        return ChunkRunOutcome.Continue({ cursor: yield* flushAndPack(), diagnostics: diag() });
      }
    }

    while (state.pagesExecutedThisChunk < limits.maxPagesPerChunk) {
      const midExpiry = checkLifetime(serializedLastByLane(), state.originRequestTimes);

      if (midExpiry === "restarted") {
        state = toStepState(progress);
        continue;
      }

      if (midExpiry === "expired-second")
        return fail(yield* flushAndPack(), `Census lifetime expired twice for ${progress.source}.`);

      const nextPage = state.waiting.shift();

      if (nextPage === undefined) break;

      if (state.doneKeySet.has(nextPage.key)) continue;

      if (
        nextPage.yardCode !== undefined &&
        state.heldYards.some((e) => e.yardCode === nextPage.yardCode)
      ) {
        state.doneKeySet.add(nextPage.key);
        continue;
      }

      const d = yield* executeSinglePageStep({
        definition: input.definition,
        page: nextPage,
        state,
        limits,
        transports: input.transports,
        session,
        retryLaterCount: progress.retryLaterCount,
        priorRun: input.priorState,
        photoMirror: input.photoMirror,
        now,
        sleep,
        emitWarning,
      });

      if (d.kind === "continue-chunk")
        return ChunkRunOutcome.Continue({ cursor: yield* flushAndPack(), diagnostics: diag() });

      if (d.kind === "defer")
        return ChunkRunOutcome.Defer({
          cursor: yield* flushAndPack(),
          deferMs: d.deferMs,
          reason: d.reason,
          ...(d.httpStatus !== undefined ? { httpStatus: d.httpStatus } : undefined),
          diagnostics: diag(),
        });

      if (d.kind === "failed") return fail(yield* flushAndPack(), d.reason);

      if (d.kind === "retry-later") {
        const nextRetries = progress.retryLaterCount + 1;
        const cursor = yield* flushAndPack(nextRetries);

        return nextRetries < limits.maxRetryLaterAttempts
          ? ChunkRunOutcome.RetryLater({
              cursor,
              retryAfterMs: d.retryAfterMs,
              reason: d.reason,
              outcomes: [],
              diagnostics: diag(),
            })
          : fail(
              cursor,
              `Exhausted ${limits.maxRetryLaterAttempts} retry-later attempts: ${d.reason}`,
            );
      }

      if (d.kind === "restart-retry-later") {
        const nextRetries = progress.retryLaterCount + 1;

        if (nextRetries < limits.maxRetryLaterAttempts) {
          emitWarning(
            `Census drift for ${progress.source} (retry ${nextRetries}/${limits.maxRetryLaterAttempts}): ${d.reason}`,
          );

          const cursor = yield* pack(
            fresh(
              progress.restartsThisAttempt,
              nextRetries,
              true,
              serializedLastByLane(),
              state.originRequestTimes,
            ),
          );

          return ChunkRunOutcome.RetryLater({
            cursor,
            retryAfterMs: d.retryAfterMs,
            reason: d.reason,
            outcomes: [],
            diagnostics: diag(),
          });
        }

        const exhaustedDetail = `Exhausted ${limits.maxRetryLaterAttempts} retry-later attempts after census drift: ${d.reason}`;

        if (nextPage.yardCode !== undefined) {
          emitWarning(`Holding yard "${nextPage.yardCode}" after census drift: ${exhaustedDetail}`);

          if (!state.heldYards.some((e) => e.yardCode === nextPage.yardCode)) {
            state.heldYards.push({
              yardCode: nextPage.yardCode,
              reason: "unreadable-opening",
              detail: exhaustedDetail,
            });
          }

          state.doneKeySet.add(nextPage.key);
          state.pagesExecutedThisChunk += 1;
          continue;
        }

        const freshCursor = yield* pack(
          fresh(
            progress.restartsThisAttempt,
            nextRetries,
            true,
            serializedLastByLane(),
            state.originRequestTimes,
          ),
        );

        return fail(freshCursor, exhaustedDetail);
      }

      if (state.pendingPhotoMirrors.length > 0) {
        const photoDirective = yield* drainPhotos();

        if (photoDirective === "continue-chunk") {
          return ChunkRunOutcome.Continue({ cursor: yield* flushAndPack(), diagnostics: diag() });
        }
      }

      if (state.stagedVehicles.length >= ENGINE_LIMITS.maxVehiclesPerPart) yield* flushStaged();
    }

    yield* flushStaged();

    for (let i = state.waiting.length - 1; i >= 0; i -= 1) {
      const queued = state.waiting[i];

      if (
        queued?.yardCode !== undefined &&
        state.heldYards.some((e) => e.yardCode === queued.yardCode)
      ) {
        state.doneKeySet.add(queued.key);
        state.waiting.splice(i, 1);
      }
    }

    if (state.waiting.length > 0 || state.pendingPhotoMirrors.length > 0)
      return ChunkRunOutcome.Continue({ cursor: yield* pack(snapshot()), diagnostics: diag() });

    const allYards = resolveAllYards(input.definition, state.discoveredYards);

    if (allYards.length === 0) {
      return fail(
        yield* pack(
          fresh(
            progress.restartsThisAttempt,
            progress.retryLaterCount + 1,
            true,
            serializedLastByLane(),
            state.originRequestTimes,
          ),
        ),
        `Source ${input.definition.source} discovered zero yards.`,
      );
    }

    const finalized = yield* finalizeRunYards({
      yards: allYards,
      entries: yield* readAllVehicles(input.partStore, state.vehicleParts),
      stepState: state,
      priorState: input.priorState,
      partStore: input.partStore,
      scope: activeScope(),
      notReadMaxRatio: limits.notReadMaxRatio,
      realVinConflictPolicy: input.definition.realVinConflictPolicy,
      emitWarning,
    });

    const accepted = finalized.outcomes.filter((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o));

    const kept = finalized.outcomes.flatMap((o) =>
      VerifiedYardOutcomes.$is("KeptYard")(o) ? [o] : [],
    );

    if (accepted.length === 0 && kept.length > 0) {
      const nextRetries = progress.retryLaterCount + 1;

      const cursor = yield* pack(
        fresh(
          progress.restartsThisAttempt,
          nextRetries,
          true,
          serializedLastByLane(),
          state.originRequestTimes,
        ),
      );

      if (
        kept.every((k) => TRANSIENT_KEPT.has(k.reason)) &&
        nextRetries < limits.maxRetryLaterAttempts
      ) {
        const refusalStatuses = [
          ...new Set(
            kept.flatMap((y) => {
              const status = extractRefusalHttpStatus(y.detail);

              return status !== null ? [`HTTP ${status}`] : [];
            }),
          ),
        ];

        const statusSuffix = refusalStatuses.length > 0 ? ` (${refusalStatuses.join(", ")})` : "";

        return ChunkRunOutcome.RetryLater({
          cursor,
          retryAfterMs: computeDeferredCooldownMs(null, limits),
          reason: `All ${kept.length} yard(s) kept due to transient transport block${statusSuffix}; retrying later today.`,
          outcomes: finalized.outcomes,
          diagnostics: diag(),
        });
      }

      return fail(
        cursor,
        `Zero accepted yards (${kept.map(keptYardFailureLabel).join(", ")}).`,
        finalized.outcomes,
      );
    }

    return ChunkRunOutcome.Complete({
      cursor: yield* pack(snapshot(finalized.finalVehicleParts)),
      outcomes: finalized.outcomes,
      vehicleParts: finalized.finalVehicleParts,
      counts: { ...state.counts },
      contactChecks: contactChecks(
        state.contactFindings,
        accepted.map((outcome) => outcome.yard),
      ),
      diagnostics: diag(),
    });
  });
}
