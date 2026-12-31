import { randomBytes } from "node:crypto";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Effect, Option, Schema, Semaphore } from "effect";
import { URGIIS_TENANT_CODES, type UrgiisTenantCode } from "./autonomous-coordinator.ts";
import { IngestionDay, SourceRunOutcome } from "./contracts.ts";
import {
  CHECKPOINT_RESUME_DELAY_MS,
  STALE_IN_FLIGHT_TAKEOVER_MS,
  internalRetryDelayMs,
  isCheckpointResumeError,
  isInternalIngestionError,
  isRateLimitCooldownError,
  parseCheckpointCooldownMs,
  parseConsecutiveInternalRetries,
} from "./schedule.ts";
import {
  URGIIS_MAX_YARD_RETRIES_PER_DAY,
  URGIIS_SHARED_GROUP_DEFER_DELAY_MS,
  URGIIS_YARD_RETRY_DELAY_MS,
} from "./urgiis-yard-retry.ts";

export const OPERATOR_PASS_STATE_KEY = "operator-pass-state:v1";
export const MAX_QUEUED_OPERATOR_PASSES = 32;
export const DEFAULT_DRAIN_TTL_MS = 15 * 60 * 1000;
export const MAX_DRAIN_TTL_MS = 15 * 60 * 1000;
export const HELD_LARGE_SLOT_RETRY_DELAY_MS = 30 * 1000;
export const MAX_HELD_LARGE_SLOT_WAIT_MS = 30 * 60 * 1000;
export const MAX_OPERATOR_URGIIS_SCOPED_RETRIES = 3;
export const OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS = 2 * 60 * 1000;
const MAX_RECENT_OPERATOR_PASSES = 10;
const MAX_OUTCOME_ERROR_LEN = 300;

export const UrgiisTenantCodeSchema = Schema.Literals(URGIIS_TENANT_CODES);

const UrgiisRetrySchema = Schema.Struct({
  tenantCode: UrgiisTenantCodeSchema,
  attempt: Schema.Number,
});

type UrgiisRetry = typeof UrgiisRetrySchema.Type;

export interface OperatorPassRequest {
  readonly day: typeof IngestionDay.Type;
  readonly sources?: readonly IngestionSource[];
  readonly maxSources?: number;
  readonly republish: boolean;
  readonly notBefore?: number;
  readonly urgiisTenantCode?: UrgiisTenantCode;
  readonly urgiisRetry?: UrgiisRetry;
}

export interface DrainStateSnapshot {
  readonly active: boolean;
  readonly drainUntil: number | null;
}

export interface SetDrainResult {
  readonly draining: true;
  readonly drainUntil: number;
  readonly activePasses: readonly string[];
  readonly activeOperatorPass: string | null;
}

export interface ClearDrainResult {
  readonly draining: false;
  readonly drainUntil: null;
  readonly resumedPasses: readonly string[];
  readonly activePasses: readonly string[];
  readonly activeOperatorPass: string | null;
}

const OperatorPassOutcomeSummarySchema = Schema.Struct({
  source: IngestionSource,
  runId: Schema.NonEmptyString,
  status: SourceRunOutcome.fields.status,
  accepted: Schema.optionalKey(Schema.Number),
  observed: Schema.optionalKey(Schema.Number),
  yards: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
});

type OperatorPassOutcomeSummary = typeof OperatorPassOutcomeSummarySchema.Type;

const OperatorPassResultSummarySchema = Schema.Struct({
  status: Schema.Literals(["ok", "draining", "unconfigured", "not_enrolled", "disabled"]),
  dueCount: Schema.optionalKey(Schema.Number),
  processedCount: Schema.optionalKey(Schema.Number),
  heldLargeSources: Schema.optionalKey(Schema.Array(IngestionSource)),
  drained: Schema.optionalKey(Schema.Boolean),
  sharedGroupDeferred: Schema.optionalKey(Schema.Boolean),
  outcomes: Schema.Array(OperatorPassOutcomeSummarySchema),
});

export type OperatorPassResultSummary = typeof OperatorPassResultSummarySchema.Type;

const QueuedOperatorPassSchema = Schema.Struct({
  passId: Schema.NonEmptyString,
  status: Schema.Literals(["queued", "waiting_large_slot"]),
  day: IngestionDay,
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  maxSources: Schema.optionalKey(Schema.Number),
  republish: Schema.Boolean,
  urgiisTenantCode: Schema.optionalKey(UrgiisTenantCodeSchema),
  urgiisRetry: Schema.optionalKey(UrgiisRetrySchema),
  scopedRetryAttempt: Schema.optionalKey(Schema.Number),
  enqueuedAt: Schema.Number,
  notBefore: Schema.optionalKey(Schema.Number),
  resumedFromPassId: Schema.optionalKey(Schema.NonEmptyString),
  holdStartedAt: Schema.optionalKey(Schema.Number),
  holdUntil: Schema.optionalKey(Schema.Number),
  holdAttempts: Schema.optionalKey(Schema.Number),
  lastHoldError: Schema.optionalKey(Schema.String),
});

const RunningOperatorPassSchema = Schema.Struct({
  passId: Schema.NonEmptyString,
  status: Schema.Literal("running"),
  day: IngestionDay,
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  maxSources: Schema.optionalKey(Schema.Number),
  republish: Schema.Boolean,
  urgiisTenantCode: Schema.optionalKey(UrgiisTenantCodeSchema),
  urgiisRetry: Schema.optionalKey(UrgiisRetrySchema),
  scopedRetryAttempt: Schema.optionalKey(Schema.Number),
  enqueuedAt: Schema.Number,
  startedAt: Schema.Number,
  resumedFromPassId: Schema.optionalKey(Schema.NonEmptyString),
  holdStartedAt: Schema.optionalKey(Schema.Number),
  holdUntil: Schema.optionalKey(Schema.Number),
  holdAttempts: Schema.optionalKey(Schema.Number),
});

const CompletedOperatorPassSchema = Schema.Struct({
  passId: Schema.NonEmptyString,
  status: Schema.Literal("completed"),
  day: IngestionDay,
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  maxSources: Schema.optionalKey(Schema.Number),
  republish: Schema.Boolean,
  urgiisTenantCode: Schema.optionalKey(UrgiisTenantCodeSchema),
  urgiisRetry: Schema.optionalKey(UrgiisRetrySchema),
  scopedRetryAttempt: Schema.optionalKey(Schema.Number),
  enqueuedAt: Schema.Number,
  startedAt: Schema.Number,
  finishedAt: Schema.Number,
  result: OperatorPassResultSummarySchema,
});

const FailedOperatorPassSchema = Schema.Struct({
  passId: Schema.NonEmptyString,
  status: Schema.Literals(["failed", "interrupted"]),
  day: IngestionDay,
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  maxSources: Schema.optionalKey(Schema.Number),
  republish: Schema.Boolean,
  urgiisTenantCode: Schema.optionalKey(UrgiisTenantCodeSchema),
  urgiisRetry: Schema.optionalKey(UrgiisRetrySchema),
  scopedRetryAttempt: Schema.optionalKey(Schema.Number),
  enqueuedAt: Schema.Number,
  startedAt: Schema.Number,
  finishedAt: Schema.Number,
  error: Schema.String,
});

const RecentOperatorPassSchema = Schema.Union([
  CompletedOperatorPassSchema,
  FailedOperatorPassSchema,
]);

const OperatorPassStateSchema = Schema.Struct({
  active: Schema.NullOr(RunningOperatorPassSchema),
  queued: Schema.Array(QueuedOperatorPassSchema),
  recent: Schema.Array(RecentOperatorPassSchema),
  drainUntil: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

type QueuedOperatorPass = typeof QueuedOperatorPassSchema.Type;

type RunningOperatorPass = typeof RunningOperatorPassSchema.Type;

type RecentOperatorPass = typeof RecentOperatorPassSchema.Type;

export type OperatorPassStatusSnapshot = typeof OperatorPassStateSchema.Type;

export type EnqueueOperatorPassResult =
  | {
      readonly accepted: true;
      readonly pass: QueuedOperatorPass;
      readonly queuePosition: number;
    }
  | {
      readonly accepted: false;
      readonly reason: "queue_full";
      readonly maxQueued: number;
    };

export interface OperatorPassStorage {
  readonly get: (key: string) => Effect.Effect<unknown>;
  readonly put: (key: string, value: OperatorPassStatusSnapshot) => Effect.Effect<void>;
  readonly getAlarm: () => Effect.Effect<number | null>;
  readonly setAlarm: (scheduledTime: number) => Effect.Effect<void>;
}

const decodeStoredState = Schema.decodeUnknownOption(OperatorPassStateSchema);

const EMPTY_STATE: OperatorPassStatusSnapshot = {
  active: null,
  queued: [],
  recent: [],
  drainUntil: null,
};

const SETTLED_OUTCOME_STATUSES = new Set<SourceRunOutcome["status"]>([
  "published",
  "already_published",
  "rejected",
  "paused_source",
  "missing_baseline",
]);

function isSettledDrainOutcome(
  outcome: OperatorPassOutcomeSummary,
  heldLargeSources: ReadonlySet<IngestionSource>,
): boolean {
  if (SETTLED_OUTCOME_STATUSES.has(outcome.status)) return true;

  if (outcome.status === "held") {
    if (heldLargeSources.has(outcome.source)) return false;

    const error = outcome.error ?? null;

    return !isCheckpointResumeError(error) || isRateLimitCooldownError(error);
  }

  return false;
}

function truncateError(error: string): string {
  return error.length > MAX_OUTCOME_ERROR_LEN ? error.slice(0, MAX_OUTCOME_ERROR_LEN) : error;
}

function effectiveDrainUntilOf(
  drainUntil: number | null | undefined,
  nowMs: number,
): number | null {
  return drainUntil !== undefined && drainUntil !== null && nowMs < drainUntil ? drainUntil : null;
}

function nextAlarmTime(
  queued: readonly QueuedOperatorPass[],
  effectiveDrainUntil: number | null,
  nowMs: number,
): number | null {
  if (queued.length === 0) return null;

  let earliestReady = Number.POSITIVE_INFINITY;

  for (const pass of queued) {
    const readyAt = pass.notBefore ?? nowMs;

    if (readyAt < earliestReady) earliestReady = readyAt;
  }

  return Math.max(nowMs, effectiveDrainUntil ?? nowMs, earliestReady);
}

function clampDrainTtlMs(ttlMs: number | undefined): number {
  if (ttlMs === undefined || !Number.isFinite(ttlMs)) return DEFAULT_DRAIN_TTL_MS;

  return Math.max(1, Math.min(Math.floor(ttlMs), MAX_DRAIN_TTL_MS));
}

export function summarizePassResult(result: {
  readonly status: "ok" | "draining" | "unconfigured" | "not_enrolled" | "disabled";
  readonly dueCount?: number;
  readonly processedCount?: number;
  readonly heldLargeSources?: readonly IngestionSource[];
  readonly drained?: boolean;
  readonly sharedGroupDeferred?: boolean;
  readonly outcomes: readonly SourceRunOutcome[];
}): OperatorPassResultSummary {
  const outcomes: OperatorPassOutcomeSummary[] = result.outcomes.map((outcome) => ({
    source: outcome.source,
    runId: outcome.runId,
    status: outcome.status,
    ...(outcome.accepted !== undefined ? { accepted: outcome.accepted } : undefined),
    ...(outcome.observed !== undefined ? { observed: outcome.observed } : undefined),
    ...(outcome.yards !== undefined ? { yards: outcome.yards } : undefined),
    ...(outcome.error !== undefined ? { error: truncateError(outcome.error) } : undefined),
  }));

  return {
    status: result.status,
    ...(result.dueCount !== undefined ? { dueCount: result.dueCount } : undefined),
    ...(result.processedCount !== undefined
      ? { processedCount: result.processedCount }
      : undefined),
    ...(result.heldLargeSources !== undefined && result.heldLargeSources.length > 0
      ? { heldLargeSources: [...result.heldLargeSources] }
      : undefined),
    ...(result.drained !== undefined ? { drained: result.drained } : undefined),
    ...(result.sharedGroupDeferred !== undefined
      ? { sharedGroupDeferred: result.sharedGroupDeferred }
      : undefined),
    outcomes,
  };
}

function defaultPassId(day: typeof IngestionDay.Type, nowMs: number): string {
  return `op-${day}-${nowMs}-${randomBytes(4).toString("hex")}`;
}

interface OperatorPassCoordinator {
  readonly enqueue: (request: OperatorPassRequest) => Effect.Effect<EnqueueOperatorPassResult>;
  readonly getStatus: () => Effect.Effect<OperatorPassStatusSnapshot>;
  readonly getDrainState: () => Effect.Effect<DrainStateSnapshot>;
  readonly setDrain: (ttlMs?: number) => Effect.Effect<SetDrainResult>;
  readonly clearDrain: () => Effect.Effect<ClearDrainResult>;
  readonly alarm: () => Effect.Effect<void>;
}

/**
 * Coordinates detached operator `POST /run` passes and durable deploy-drain
 * state inside a Durable Object.
 *
 * `enqueue()` persists the request to DO storage, arms a native DO alarm, and
 * returns immediately so HTTP callers never block on multi-minute crawls or
 * kill a pass by disconnecting. `setDrain()` persists a bounded `drainUntil`
 * timestamp (max 15m auto-expiry) so deploys can drain active chunks cleanly
 * and auto-resume any drained operator passes after `clearDrain()` or expiry.
 *
 * Storage mutations are serialized with a local semaphore that is never held
 * across `runPass()`, so `getStatus()`, `getDrainState()`, `setDrain()`,
 * `clearDrain()`, and `enqueue()` remain responsive while a pass runs.
 */
export const createOperatorPassCoordinator = (params: {
  readonly storage: OperatorPassStorage;
  readonly now: () => Effect.Effect<number>;
  readonly runPass: (
    pass: RunningOperatorPass,
    shouldDrain: () => Effect.Effect<boolean>,
  ) => Effect.Effect<OperatorPassResultSummary, unknown>;
  /** Decides whether a failed/blocked URG single-tenant retry pass is still
   * eligible for another hourly attempt (unsettled closing drift). Defaults to
   * true when omitted. */
  readonly canRetryUrgiisTenant?: (params: {
    readonly day: typeof IngestionDay.Type;
    readonly tenantCode: UrgiisTenantCode;
    readonly runId: string | undefined;
    readonly attempt: number;
    readonly nowMs: number;
  }) => Effect.Effect<boolean, unknown>;
  /** Called once a URG single-tenant retry stops without publishing (after all
   * retries fail, the UTC day rolls, or a non-retryable / cap block occurs). */
  readonly onUrgiisRetryExhausted?: (params: {
    readonly day: typeof IngestionDay.Type;
    readonly tenantCode: UrgiisTenantCode;
    readonly runId: string | undefined;
    readonly pendingRetryTenants: readonly UrgiisTenantCode[];
  }) => Effect.Effect<void>;
  readonly nextId?: (day: typeof IngestionDay.Type, nowMs: number) => string;
}): Effect.Effect<OperatorPassCoordinator> =>
  Effect.gen(function* () {
    const mutex = yield* Semaphore.make(1);
    const makeId = params.nextId ?? defaultPassId;
    let isExecutingLocally = false;

    const readState = (): Effect.Effect<OperatorPassStatusSnapshot> =>
      params.storage.get(OPERATOR_PASS_STATE_KEY).pipe(
        Effect.map((raw) => {
          if (raw === undefined) return EMPTY_STATE;
          const decoded = decodeStoredState(raw);

          return Option.isSome(decoded) ? decoded.value : EMPTY_STATE;
        }),
      );

    const writeState = (state: OperatorPassStatusSnapshot): Effect.Effect<void> =>
      params.storage.put(OPERATOR_PASS_STATE_KEY, state);

    const prependRecent = (
      recent: readonly RecentOperatorPass[],
      entry: RecentOperatorPass,
    ): RecentOperatorPass[] => [entry, ...recent].slice(0, MAX_RECENT_OPERATOR_PASSES);

    type ExhaustedUrgiisRetry = {
      readonly day: typeof IngestionDay.Type;
      readonly tenantCode: UrgiisTenantCode;
      readonly runId: string | undefined;
    };

    type ExhaustedUrgiisRetryEvent = ExhaustedUrgiisRetry & {
      readonly pendingRetryTenants: readonly UrgiisTenantCode[];
    };

    const pendingUrgiisRetryTenants = (
      day: typeof IngestionDay.Type,
      active: RunningOperatorPass | null,
      queued: readonly QueuedOperatorPass[],
    ): readonly UrgiisTenantCode[] => {
      const pending = new Set<UrgiisTenantCode>();

      if (active?.day === day && active.urgiisRetry !== undefined) {
        pending.add(active.urgiisRetry.tenantCode);
      }

      for (const item of queued) {
        if (item.day === day && item.urgiisRetry !== undefined) {
          pending.add(item.urgiisRetry.tenantCode);
        }
      }

      return [...pending];
    };

    const makeUrgiisRetryQueuedPass = (
      day: typeof IngestionDay.Type,
      retry: UrgiisRetry,
      nowMs: number,
      delayMs: number,
      resumedFromPassId: string,
    ): QueuedOperatorPass => ({
      passId: makeId(day, nowMs),
      status: "queued",
      day,
      sources: ["urgiis"],
      republish: true,
      urgiisRetry: retry,
      enqueuedAt: nowMs,
      notBefore: nowMs + delayMs,
      resumedFromPassId,
    });

    const makeUrgiisScopedQueuedPass = (
      day: typeof IngestionDay.Type,
      tenantCode: UrgiisTenantCode,
      nowMs: number,
      delayMs: number,
      resumedFromPassId: string,
      scopedRetryAttempt?: number,
    ): QueuedOperatorPass => ({
      passId: makeId(day, nowMs),
      status: "queued",
      day,
      sources: ["urgiis"],
      republish: true,
      urgiisTenantCode: tenantCode,
      ...(scopedRetryAttempt !== undefined ? { scopedRetryAttempt } : undefined),
      enqueuedAt: nowMs,
      notBefore: nowMs + delayMs,
      resumedFromPassId,
    });

    /** Single decision path for every unpublished URG per-yard retry ending:
     * checkpoint resume, shared-group peer deferral, throw, DO eviction,
     * 30-minute large-slot timeout, midnight rollover / `not_due`, or blocked. */
    const resolveUnpublishedUrgiisRetry = (info: {
      readonly pass: RunningOperatorPass;
      readonly nowMs: number;
      readonly result?: OperatorPassResultSummary;
    }): Effect.Effect<
      | { readonly kind: "done" }
      | { readonly kind: "requeue"; readonly pass: QueuedOperatorPass }
      | { readonly kind: "exhausted"; readonly exhausted: ExhaustedUrgiisRetry }
    > =>
      Effect.gen(function* () {
        const retry = info.pass.urgiisRetry;

        if (retry === undefined) return { kind: "done" as const };

        const { tenantCode, attempt } = retry;
        const urgOutcome = info.result?.outcomes.find((o) => o.source === "urgiis");

        if (urgOutcome?.status === "published") return { kind: "done" as const };

        const sameUtcDay = new Date(info.nowMs).toISOString().slice(0, 10) === info.pass.day;

        if (
          sameUtcDay &&
          urgOutcome?.status === "held" &&
          isCheckpointResumeError(urgOutcome.error ?? null)
        ) {
          const cooldownMs =
            parseCheckpointCooldownMs(urgOutcome.error ?? null) ?? CHECKPOINT_RESUME_DELAY_MS;

          return {
            kind: "requeue" as const,
            pass: makeUrgiisRetryQueuedPass(
              info.pass.day,
              retry,
              info.nowMs,
              cooldownMs,
              info.pass.passId,
            ),
          };
        }

        if (sameUtcDay && info.result?.sharedGroupDeferred === true) {
          return {
            kind: "requeue" as const,
            pass: makeUrgiisRetryQueuedPass(
              info.pass.day,
              retry,
              info.nowMs,
              URGIIS_SHARED_GROUP_DEFER_DELAY_MS,
              info.pass.passId,
            ),
          };
        }

        if (
          sameUtcDay &&
          attempt < URGIIS_MAX_YARD_RETRIES_PER_DAY &&
          (params.canRetryUrgiisTenant === undefined ||
            (yield* params
              .canRetryUrgiisTenant({
                day: info.pass.day,
                tenantCode,
                runId: urgOutcome?.runId,
                attempt,
                nowMs: info.nowMs,
              })
              .pipe(Effect.catchCause(() => Effect.succeed(false)))))
        ) {
          return {
            kind: "requeue" as const,
            pass: makeUrgiisRetryQueuedPass(
              info.pass.day,
              { tenantCode, attempt: attempt + 1 },
              info.nowMs,
              URGIIS_YARD_RETRY_DELAY_MS,
              info.pass.passId,
            ),
          };
        }

        return {
          kind: "exhausted" as const,
          exhausted: {
            day: info.pass.day,
            tenantCode,
            runId: urgOutcome?.runId,
          },
        };
      });

    const notifyExhaustedUrgiisRetry = (
      exhausted: ExhaustedUrgiisRetryEvent | null,
    ): Effect.Effect<void> =>
      exhausted !== null && params.onUrgiisRetryExhausted
        ? params.onUrgiisRetryExhausted(exhausted).pipe(Effect.catchCause(() => Effect.void))
        : Effect.void;

    const enqueue = (request: OperatorPassRequest): Effect.Effect<EnqueueOperatorPassResult> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const state = yield* readState();

          if (request.urgiisRetry !== undefined) {
            const tenantCode = request.urgiisRetry.tenantCode;

            const existingIdx = state.queued.findIndex(
              (item) => item.day === request.day && item.urgiisRetry?.tenantCode === tenantCode,
            );

            if (existingIdx >= 0) {
              const existing = state.queued[existingIdx];

              if (existing) {
                return {
                  accepted: true as const,
                  pass: existing,
                  queuePosition: existingIdx,
                };
              }
            }
          }

          if (state.queued.length >= MAX_QUEUED_OPERATOR_PASSES) {
            return {
              accepted: false as const,
              reason: "queue_full" as const,
              maxQueued: MAX_QUEUED_OPERATOR_PASSES,
            };
          }

          const nowMs = yield* params.now();
          const effectiveDrainUntil = effectiveDrainUntilOf(state.drainUntil, nowMs);
          const passId = makeId(request.day, nowMs);

          const pass: QueuedOperatorPass = {
            passId,
            status: "queued",
            day: request.day,
            ...(request.sources !== undefined ? { sources: [...request.sources] } : undefined),
            ...(request.maxSources !== undefined ? { maxSources: request.maxSources } : undefined),
            republish: request.republish,
            ...(request.urgiisTenantCode !== undefined
              ? { urgiisTenantCode: request.urgiisTenantCode }
              : undefined),
            ...(request.urgiisRetry !== undefined
              ? { urgiisRetry: request.urgiisRetry }
              : undefined),
            enqueuedAt: nowMs,
            ...(request.notBefore !== undefined ? { notBefore: request.notBefore } : undefined),
          };

          const queuePosition = state.queued.length;
          const nextQueued = [...state.queued, pass];

          yield* writeState({
            active: state.active,
            queued: nextQueued,
            recent: state.recent,
            drainUntil: effectiveDrainUntil,
          });

          if (!isExecutingLocally) {
            const targetAlarm = nextAlarmTime(nextQueued, effectiveDrainUntil, nowMs);

            if (targetAlarm !== null) {
              const existingAlarm = yield* params.storage.getAlarm();

              if (existingAlarm === null || targetAlarm < existingAlarm) {
                yield* params.storage.setAlarm(targetAlarm);
              }
            }
          }

          return {
            accepted: true as const,
            pass,
            queuePosition,
          };
        }),
      );

    const getStatus = (): Effect.Effect<OperatorPassStatusSnapshot> =>
      Effect.gen(function* () {
        const [state, nowMs] = yield* Effect.all([readState(), params.now()]);

        return {
          active: state.active,
          queued: state.queued,
          recent: state.recent,
          drainUntil: effectiveDrainUntilOf(state.drainUntil, nowMs),
        };
      });

    const getDrainState = (): Effect.Effect<DrainStateSnapshot> =>
      Effect.gen(function* () {
        const [state, nowMs] = yield* Effect.all([readState(), params.now()]);
        const drainUntil = effectiveDrainUntilOf(state.drainUntil, nowMs);

        return {
          active: drainUntil !== null,
          drainUntil,
        };
      });

    const setDrain = (ttlMs?: number): Effect.Effect<SetDrainResult> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const [state, nowMs] = yield* Effect.all([readState(), params.now()]);
          const drainUntil = nowMs + clampDrainTtlMs(ttlMs);

          yield* writeState({
            active: state.active,
            queued: state.queued,
            recent: state.recent,
            drainUntil,
          });

          if (!isExecutingLocally) {
            const targetAlarm = nextAlarmTime(state.queued, drainUntil, nowMs);

            if (targetAlarm !== null) {
              yield* params.storage.setAlarm(targetAlarm);
            }
          }

          const activeOperatorPass = state.active?.passId ?? null;

          return {
            draining: true as const,
            drainUntil,
            activePasses: activeOperatorPass !== null ? [activeOperatorPass] : [],
            activeOperatorPass,
          };
        }),
      );

    const clearDrain = (): Effect.Effect<ClearDrainResult> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const [state, nowMs] = yield* Effect.all([readState(), params.now()]);

          yield* writeState({
            active: state.active,
            queued: state.queued,
            recent: state.recent,
            drainUntil: null,
          });

          if (!isExecutingLocally) {
            const targetAlarm = nextAlarmTime(state.queued, null, nowMs);

            if (targetAlarm !== null) {
              yield* params.storage.setAlarm(targetAlarm);
            }
          }

          const activeOperatorPass = state.active?.passId ?? null;

          return {
            draining: false as const,
            drainUntil: null,
            resumedPasses: state.queued.map((pass) => pass.passId),
            activePasses: activeOperatorPass !== null ? [activeOperatorPass] : [],
            activeOperatorPass,
          };
        }),
      );

    const alarm = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (isExecutingLocally) return;

        let interruptedExhausted: ExhaustedUrgiisRetryEvent | null = null;

        const startedPass = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            if (isExecutingLocally) return null;

            const state = yield* readState();
            const nowMs = yield* params.now();
            const effectiveDrainUntil = effectiveDrainUntilOf(state.drainUntil, nowMs);
            let recent = state.recent;
            let queued = state.queued;

            let stateDirty =
              state.drainUntil !== undefined &&
              state.drainUntil !== null &&
              effectiveDrainUntil === null;

            // If storage still holds an `active` pass while `isExecutingLocally`
            // is false, the previous DO isolate was evicted or crashed mid-pass.
            // Record the interruption honestly and route any URG per-yard retry
            // through the unified retry-or-exhausted path so alerts are never lost.
            if (state.active !== null) {
              const interrupted: RecentOperatorPass = {
                passId: state.active.passId,
                status: "interrupted",
                day: state.active.day,
                ...(state.active.sources !== undefined
                  ? { sources: state.active.sources }
                  : undefined),
                ...(state.active.maxSources !== undefined
                  ? { maxSources: state.active.maxSources }
                  : undefined),
                republish: state.active.republish,
                ...(state.active.urgiisTenantCode !== undefined
                  ? { urgiisTenantCode: state.active.urgiisTenantCode }
                  : undefined),
                ...(state.active.urgiisRetry !== undefined
                  ? { urgiisRetry: state.active.urgiisRetry }
                  : undefined),
                enqueuedAt: state.active.enqueuedAt,
                startedAt: state.active.startedAt,
                finishedAt: nowMs,
                error: "Operator pass interrupted before completion (isolate eviction or restart).",
              };

              recent = prependRecent(recent, interrupted);
              stateDirty = true;

              if (state.active.urgiisRetry !== undefined) {
                const recovery = yield* resolveUnpublishedUrgiisRetry({
                  pass: state.active,
                  nowMs,
                });

                if (recovery.kind === "requeue") {
                  queued = [...queued, recovery.pass];
                } else if (recovery.kind === "exhausted") {
                  interruptedExhausted = {
                    ...recovery.exhausted,
                    pendingRetryTenants: pendingUrgiisRetryTenants(
                      recovery.exhausted.day,
                      null,
                      queued,
                    ),
                  };
                }
              } else if (state.active.urgiisTenantCode !== undefined) {
                const sameUtcDay = new Date(nowMs).toISOString().slice(0, 10) === state.active.day;
                const currentRetries = state.active.scopedRetryAttempt ?? 0;

                if (sameUtcDay && currentRetries < MAX_OPERATOR_URGIIS_SCOPED_RETRIES) {
                  const retryNotBefore = Math.max(
                    nowMs + OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS,
                    state.active.startedAt + STALE_IN_FLIGHT_TAKEOVER_MS,
                  );

                  queued = [
                    ...queued,
                    makeUrgiisScopedQueuedPass(
                      state.active.day,
                      state.active.urgiisTenantCode,
                      nowMs,
                      retryNotBefore - nowMs,
                      state.active.passId,
                      currentRetries + 1,
                    ),
                  ];
                }
              }
            }

            // Refuse to start new passes while drain is active; re-arm for
            // drainUntil (or later notBefore) instead of dropping queued work.
            if (effectiveDrainUntil !== null) {
              if (stateDirty) {
                yield* writeState({
                  active: null,
                  queued,
                  recent,
                  drainUntil: effectiveDrainUntil,
                });
              }

              const targetAlarm = nextAlarmTime(queued, effectiveDrainUntil, nowMs);

              if (targetAlarm !== null) {
                yield* params.storage.setAlarm(targetAlarm);
              }

              return null;
            }

            if (queued.length === 0) {
              if (stateDirty) {
                yield* writeState({ active: null, queued: [], recent, drainUntil: null });
              }

              return null;
            }

            // Pick the earliest queued pass whose `notBefore` backoff has elapsed
            // so newly enqueued passes (e.g. small sources) are never starved
            // behind another pass waiting on a checkpoint resume or busy large slot.
            const readyIndex = queued.findIndex(
              (pass) => pass.notBefore === undefined || nowMs >= pass.notBefore,
            );

            if (readyIndex === -1) {
              if (stateDirty) {
                yield* writeState({
                  active: null,
                  queued,
                  recent,
                  drainUntil: null,
                });
              }

              const targetAlarm = nextAlarmTime(queued, null, nowMs);

              if (targetAlarm !== null) {
                yield* params.storage.setAlarm(targetAlarm);
              }

              return null;
            }

            const next = queued[readyIndex];

            if (!next) return null;

            const remaining = queued.filter((_, index) => index !== readyIndex);

            const running: RunningOperatorPass = {
              passId: next.passId,
              status: "running",
              day: next.day,
              ...(next.sources !== undefined ? { sources: next.sources } : undefined),
              ...(next.maxSources !== undefined ? { maxSources: next.maxSources } : undefined),
              republish: next.republish,
              ...(next.urgiisTenantCode !== undefined
                ? { urgiisTenantCode: next.urgiisTenantCode }
                : undefined),
              ...(next.urgiisRetry !== undefined ? { urgiisRetry: next.urgiisRetry } : undefined),
              ...(next.scopedRetryAttempt !== undefined
                ? { scopedRetryAttempt: next.scopedRetryAttempt }
                : undefined),
              enqueuedAt: next.enqueuedAt,
              startedAt: nowMs,
              ...(next.resumedFromPassId !== undefined
                ? { resumedFromPassId: next.resumedFromPassId }
                : undefined),
              ...(next.holdStartedAt !== undefined
                ? { holdStartedAt: next.holdStartedAt }
                : undefined),
              ...(next.holdUntil !== undefined ? { holdUntil: next.holdUntil } : undefined),
              ...(next.holdAttempts !== undefined
                ? { holdAttempts: next.holdAttempts }
                : undefined),
            };

            yield* writeState({ active: running, queued: remaining, recent, drainUntil: null });
            isExecutingLocally = true;

            return running;
          }),
        );

        yield* notifyExhaustedUrgiisRetry(interruptedExhausted);

        if (startedPass === null) return;

        let outcome:
          | { readonly ok: true; readonly result: OperatorPassResultSummary }
          | { readonly ok: false; readonly error: string } = {
          ok: false,
          error: "Operator pass terminated unexpectedly.",
        };

        const shouldDrain = () => getDrainState().pipe(Effect.map((drain) => drain.active));

        yield* params.runPass(startedPass, shouldDrain).pipe(
          Effect.matchCauseEffect({
            onSuccess: (result) =>
              Effect.sync(() => {
                outcome = { ok: true, result };
              }),
            onFailure: (cause) =>
              Effect.sync(() => {
                outcome = { ok: false, error: truncateError(Cause.pretty(cause)) };
              }),
          }),
          Effect.ensuring(
            mutex.withPermits(1)(
              Effect.gen(function* () {
                isExecutingLocally = false;
                const finishedAt = yield* params.now();
                const fresh = yield* readState();
                const effectiveDrainUntil = effectiveDrainUntilOf(fresh.drainUntil, finishedAt);

                const baseFields = {
                  passId: startedPass.passId,
                  day: startedPass.day,
                  ...(startedPass.sources !== undefined
                    ? { sources: startedPass.sources }
                    : undefined),
                  ...(startedPass.maxSources !== undefined
                    ? { maxSources: startedPass.maxSources }
                    : undefined),
                  republish: startedPass.republish,
                  ...(startedPass.urgiisTenantCode !== undefined
                    ? { urgiisTenantCode: startedPass.urgiisTenantCode }
                    : undefined),
                  ...(startedPass.urgiisRetry !== undefined
                    ? { urgiisRetry: startedPass.urgiisRetry }
                    : undefined),
                  enqueuedAt: startedPass.enqueuedAt,
                  startedAt: startedPass.startedAt,
                  finishedAt,
                };

                let nextQueued = fresh.queued;
                let nextRecent = fresh.recent;
                let requeuedForContinuation = false;
                let largeSlotTimedOut = false;
                let deferredToOperatorScopedHandler = false;

                const heldLargeSources =
                  outcome.ok && outcome.result.heldLargeSources !== undefined
                    ? outcome.result.heldLargeSources
                    : [];

                if (!outcome.ok) {
                  nextRecent = prependRecent(fresh.recent, {
                    ...baseFields,
                    status: "failed",
                    error: outcome.error,
                  });
                } else if (outcome.result.drained === true) {
                  nextRecent = prependRecent(fresh.recent, {
                    ...baseFields,
                    status: "completed",
                    result: outcome.result,
                  });

                  const heldLargeSet = new Set(heldLargeSources);

                  const settledSources = new Set(
                    outcome.result.outcomes
                      .filter((item) => isSettledDrainOutcome(item, heldLargeSet))
                      .map((item) => item.source),
                  );

                  const resumeSources =
                    startedPass.sources !== undefined
                      ? startedPass.sources.filter((source) => !settledSources.has(source))
                      : undefined;

                  if (resumeSources === undefined || resumeSources.length > 0) {
                    const requeuedPass: QueuedOperatorPass = {
                      passId: makeId(startedPass.day, finishedAt),
                      status: "queued",
                      day: startedPass.day,
                      ...(resumeSources !== undefined ? { sources: resumeSources } : undefined),
                      ...(startedPass.maxSources !== undefined
                        ? { maxSources: startedPass.maxSources }
                        : undefined),
                      republish: startedPass.republish,
                      ...(startedPass.urgiisTenantCode !== undefined
                        ? { urgiisTenantCode: startedPass.urgiisTenantCode }
                        : undefined),
                      ...(startedPass.urgiisRetry !== undefined
                        ? { urgiisRetry: startedPass.urgiisRetry }
                        : undefined),
                      ...(startedPass.scopedRetryAttempt !== undefined
                        ? { scopedRetryAttempt: startedPass.scopedRetryAttempt }
                        : undefined),
                      enqueuedAt: finishedAt,
                      notBefore: finishedAt + CHECKPOINT_RESUME_DELAY_MS,
                      resumedFromPassId: startedPass.passId,
                    };

                    nextQueued = [requeuedPass, ...fresh.queued];
                    requeuedForContinuation = true;
                  }
                } else if (heldLargeSources.length > 0) {
                  const processedCount = outcome.result.processedCount ?? 0;

                  const lastHoldError = truncateError(
                    outcome.result.outcomes.find(
                      (item) => item.status === "held" && item.error !== undefined,
                    )?.error ??
                      `Held: all large container slots are busy for ${heldLargeSources.join(", ")}; waiting for a free large slot.`,
                  );

                  if (processedCount > 0) {
                    nextRecent = prependRecent(fresh.recent, {
                      ...baseFields,
                      status: "completed",
                      result: outcome.result,
                    });

                    const holdUntil = finishedAt + MAX_HELD_LARGE_SLOT_WAIT_MS;

                    const followUpPass: QueuedOperatorPass = {
                      passId: makeId(startedPass.day, finishedAt),
                      status: "waiting_large_slot",
                      day: startedPass.day,
                      sources: [...heldLargeSources],
                      ...(startedPass.maxSources !== undefined
                        ? { maxSources: startedPass.maxSources }
                        : undefined),
                      republish: startedPass.republish,
                      ...(startedPass.urgiisTenantCode !== undefined
                        ? { urgiisTenantCode: startedPass.urgiisTenantCode }
                        : undefined),
                      ...(startedPass.urgiisRetry !== undefined
                        ? { urgiisRetry: startedPass.urgiisRetry }
                        : undefined),
                      ...(startedPass.scopedRetryAttempt !== undefined
                        ? { scopedRetryAttempt: startedPass.scopedRetryAttempt }
                        : undefined),
                      enqueuedAt: finishedAt,
                      notBefore: Math.min(holdUntil, finishedAt + HELD_LARGE_SLOT_RETRY_DELAY_MS),
                      resumedFromPassId: startedPass.passId,
                      holdStartedAt: finishedAt,
                      holdUntil,
                      holdAttempts: 1,
                      lastHoldError,
                    };

                    nextQueued = [...fresh.queued, followUpPass];
                    requeuedForContinuation = true;
                  } else {
                    const holdStartedAt = startedPass.holdStartedAt ?? finishedAt;

                    const holdUntil =
                      startedPass.holdUntil ?? holdStartedAt + MAX_HELD_LARGE_SLOT_WAIT_MS;

                    const holdAttempts = (startedPass.holdAttempts ?? 0) + 1;

                    if (finishedAt >= holdUntil) {
                      const waitedMs = Math.max(0, finishedAt - holdStartedAt);

                      nextRecent = prependRecent(fresh.recent, {
                        ...baseFields,
                        status: "failed",
                        error: truncateError(
                          `Timed out waiting ${waitedMs} ms (${holdAttempts} checks) for a free large container slot for ${heldLargeSources.join(", ")}. Last status: ${lastHoldError}`,
                        ),
                      });
                      largeSlotTimedOut = true;
                    } else {
                      const waitingPass: QueuedOperatorPass = {
                        passId: startedPass.passId,
                        status: "waiting_large_slot",
                        day: startedPass.day,
                        sources: [...heldLargeSources],
                        ...(startedPass.maxSources !== undefined
                          ? { maxSources: startedPass.maxSources }
                          : undefined),
                        republish: startedPass.republish,
                        ...(startedPass.urgiisTenantCode !== undefined
                          ? { urgiisTenantCode: startedPass.urgiisTenantCode }
                          : undefined),
                        ...(startedPass.urgiisRetry !== undefined
                          ? { urgiisRetry: startedPass.urgiisRetry }
                          : undefined),
                        ...(startedPass.scopedRetryAttempt !== undefined
                          ? { scopedRetryAttempt: startedPass.scopedRetryAttempt }
                          : undefined),
                        enqueuedAt: startedPass.enqueuedAt,
                        notBefore: Math.min(holdUntil, finishedAt + HELD_LARGE_SLOT_RETRY_DELAY_MS),
                        ...(startedPass.resumedFromPassId !== undefined
                          ? { resumedFromPassId: startedPass.resumedFromPassId }
                          : undefined),
                        holdStartedAt,
                        holdUntil,
                        holdAttempts,
                        lastHoldError,
                      };

                      nextQueued = [...fresh.queued, waitingPass];
                      requeuedForContinuation = true;
                    }
                  }
                } else if (
                  startedPass.urgiisTenantCode !== undefined &&
                  startedPass.urgiisRetry === undefined
                ) {
                  deferredToOperatorScopedHandler = true;
                } else {
                  nextRecent = prependRecent(fresh.recent, {
                    ...baseFields,
                    status: "completed",
                    result: outcome.result,
                  });
                }

                let exhaustedUrgiisRetry: ExhaustedUrgiisRetry | null = null;

                if (!requeuedForContinuation && startedPass.urgiisRetry !== undefined) {
                  const decision = yield* resolveUnpublishedUrgiisRetry({
                    pass: startedPass,
                    nowMs: finishedAt,
                    ...(outcome.ok ? { result: outcome.result } : undefined),
                  });

                  if (decision.kind === "requeue") {
                    nextQueued = [...nextQueued, decision.pass];
                  } else if (decision.kind === "exhausted") {
                    exhaustedUrgiisRetry = decision.exhausted;
                  }
                } else if (
                  !requeuedForContinuation &&
                  !largeSlotTimedOut &&
                  startedPass.urgiisTenantCode !== undefined
                ) {
                  const tenantCode = startedPass.urgiisTenantCode;
                  const currentRetries = startedPass.scopedRetryAttempt ?? 0;

                  const sameUtcDay =
                    new Date(finishedAt).toISOString().slice(0, 10) === startedPass.day;

                  if (!outcome.ok) {
                    if (sameUtcDay && currentRetries < MAX_OPERATOR_URGIIS_SCOPED_RETRIES) {
                      nextQueued = [
                        ...nextQueued,
                        makeUrgiisScopedQueuedPass(
                          startedPass.day,
                          tenantCode,
                          finishedAt,
                          OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS,
                          startedPass.passId,
                          currentRetries + 1,
                        ),
                      ];
                    }
                  } else if (deferredToOperatorScopedHandler) {
                    const urgOutcome = outcome.result.outcomes.find((o) => o.source === "urgiis");

                    if (outcome.result.status !== "ok" || urgOutcome?.status === "published") {
                      nextRecent = prependRecent(fresh.recent, {
                        ...baseFields,
                        status: "completed",
                        result: outcome.result,
                      });
                    } else if (
                      urgOutcome?.status === "held" &&
                      isCheckpointResumeError(urgOutcome.error ?? null)
                    ) {
                      if (sameUtcDay) {
                        nextRecent = prependRecent(fresh.recent, {
                          ...baseFields,
                          status: "completed",
                          result: outcome.result,
                        });

                        const cooldownMs =
                          parseCheckpointCooldownMs(urgOutcome.error ?? null) ??
                          CHECKPOINT_RESUME_DELAY_MS;

                        nextQueued = [
                          ...nextQueued,
                          makeUrgiisScopedQueuedPass(
                            startedPass.day,
                            tenantCode,
                            finishedAt,
                            cooldownMs,
                            startedPass.passId,
                            currentRetries > 0 ? currentRetries : undefined,
                          ),
                        ];
                      } else {
                        nextRecent = prependRecent(fresh.recent, {
                          ...baseFields,
                          status: "failed",
                          error: truncateError(
                            `Operator single-yard URG republish for "${tenantCode}" could not resume checkpoint after UTC day rollover.`,
                          ),
                        });
                      }
                    } else if (outcome.result.sharedGroupDeferred === true) {
                      if (sameUtcDay) {
                        nextQueued = [
                          ...nextQueued,
                          makeUrgiisScopedQueuedPass(
                            startedPass.day,
                            tenantCode,
                            finishedAt,
                            URGIIS_SHARED_GROUP_DEFER_DELAY_MS,
                            startedPass.passId,
                            currentRetries > 0 ? currentRetries : undefined,
                          ),
                        ];
                      } else {
                        nextRecent = prependRecent(fresh.recent, {
                          ...baseFields,
                          status: "failed",
                          error: truncateError(
                            `Operator single-yard URG republish for "${tenantCode}" remained deferred for a shared-origin peer until UTC day rollover.`,
                          ),
                        });
                      }
                    } else if (
                      urgOutcome?.status === "held" &&
                      isInternalIngestionError(urgOutcome.error ?? null)
                    ) {
                      if (sameUtcDay && currentRetries < MAX_OPERATOR_URGIIS_SCOPED_RETRIES) {
                        const internalAttempt =
                          parseConsecutiveInternalRetries(urgOutcome.error ?? null) ||
                          currentRetries + 1;

                        nextQueued = [
                          ...nextQueued,
                          makeUrgiisScopedQueuedPass(
                            startedPass.day,
                            tenantCode,
                            finishedAt,
                            internalRetryDelayMs(internalAttempt),
                            startedPass.passId,
                            currentRetries + 1,
                          ),
                        ];
                      } else {
                        nextRecent = prependRecent(fresh.recent, {
                          ...baseFields,
                          status: "failed",
                          error: truncateError(
                            `Operator single-yard URG republish for "${tenantCode}" failed after ${currentRetries + 1} attempts: ${urgOutcome.error ?? "internal error"}`,
                          ),
                        });
                      }
                    } else if (urgOutcome === undefined || urgOutcome.status === "not_due") {
                      if (sameUtcDay && currentRetries < MAX_OPERATOR_URGIIS_SCOPED_RETRIES) {
                        nextQueued = [
                          ...nextQueued,
                          makeUrgiisScopedQueuedPass(
                            startedPass.day,
                            tenantCode,
                            finishedAt,
                            OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS,
                            startedPass.passId,
                            currentRetries + 1,
                          ),
                        ];
                      } else {
                        nextRecent = prependRecent(fresh.recent, {
                          ...baseFields,
                          status: "failed",
                          error: truncateError(
                            `Operator single-yard URG republish for "${tenantCode}" did not execute after ${currentRetries + 1} attempts (urgiis busy, unpublished, or not due).`,
                          ),
                        });
                      }
                    } else {
                      nextRecent = prependRecent(fresh.recent, {
                        ...baseFields,
                        status: "completed",
                        result: outcome.result,
                      });
                    }
                  }
                }

                const nextActive =
                  fresh.active?.passId === startedPass.passId ? null : fresh.active;

                yield* writeState({
                  active: nextActive,
                  queued: nextQueued,
                  recent: nextRecent,
                  drainUntil: effectiveDrainUntil,
                });

                const targetAlarm = nextAlarmTime(nextQueued, effectiveDrainUntil, finishedAt);

                if (targetAlarm !== null) {
                  yield* params.storage.setAlarm(targetAlarm);
                }

                yield* notifyExhaustedUrgiisRetry(
                  exhaustedUrgiisRetry === null
                    ? null
                    : {
                        ...exhaustedUrgiisRetry,
                        pendingRetryTenants: pendingUrgiisRetryTenants(
                          exhaustedUrgiisRetry.day,
                          nextActive,
                          nextQueued,
                        ),
                      },
                );
              }),
            ),
          ),
        );
      });

    return { enqueue, getStatus, getDrainState, setDrain, clearDrain, alarm };
  });
