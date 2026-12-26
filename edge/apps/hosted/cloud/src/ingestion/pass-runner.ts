import { randomBytes } from "node:crypto";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Effect, Option, Schema, Semaphore } from "effect";
import { IngestionDay, SourceRunOutcome } from "./contracts.ts";

export const OPERATOR_PASS_STATE_KEY = "operator-pass-state:v1";
export const MAX_QUEUED_OPERATOR_PASSES = 16;
const MAX_RECENT_OPERATOR_PASSES = 10;
const MAX_OUTCOME_ERROR_LEN = 300;

export interface OperatorPassRequest {
  readonly day: typeof IngestionDay.Type;
  readonly sources?: readonly IngestionSource[];
  readonly maxSources?: number;
  readonly republish: boolean;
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
  status: Schema.Literals(["ok", "unconfigured", "not_enrolled", "disabled"]),
  dueCount: Schema.optionalKey(Schema.Number),
  processedCount: Schema.optionalKey(Schema.Number),
  heldLargeSources: Schema.optionalKey(Schema.Array(IngestionSource)),
  outcomes: Schema.Array(OperatorPassOutcomeSummarySchema),
});

export type OperatorPassResultSummary = typeof OperatorPassResultSummarySchema.Type;

const QueuedOperatorPassSchema = Schema.Struct({
  passId: Schema.NonEmptyString,
  status: Schema.Literal("queued"),
  day: IngestionDay,
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  maxSources: Schema.optionalKey(Schema.Number),
  republish: Schema.Boolean,
  enqueuedAt: Schema.Number,
});

const RunningOperatorPassSchema = Schema.Struct({
  passId: Schema.NonEmptyString,
  status: Schema.Literal("running"),
  day: IngestionDay,
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  maxSources: Schema.optionalKey(Schema.Number),
  republish: Schema.Boolean,
  enqueuedAt: Schema.Number,
  startedAt: Schema.Number,
});

const CompletedOperatorPassSchema = Schema.Struct({
  passId: Schema.NonEmptyString,
  status: Schema.Literal("completed"),
  day: IngestionDay,
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  maxSources: Schema.optionalKey(Schema.Number),
  republish: Schema.Boolean,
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
};

function truncateError(error: string): string {
  return error.length > MAX_OUTCOME_ERROR_LEN ? error.slice(0, MAX_OUTCOME_ERROR_LEN) : error;
}

export function summarizePassResult(result: {
  readonly status: "ok" | "unconfigured" | "not_enrolled" | "disabled";
  readonly dueCount?: number;
  readonly processedCount?: number;
  readonly heldLargeSources?: readonly IngestionSource[];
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
    outcomes,
  };
}

function defaultPassId(day: typeof IngestionDay.Type, nowMs: number): string {
  return `op-${day}-${nowMs}-${randomBytes(4).toString("hex")}`;
}

interface OperatorPassCoordinator {
  readonly enqueue: (request: OperatorPassRequest) => Effect.Effect<EnqueueOperatorPassResult>;
  readonly getStatus: () => Effect.Effect<OperatorPassStatusSnapshot>;
  readonly alarm: () => Effect.Effect<void>;
}

/**
 * Coordinates detached operator `POST /run` passes inside a Durable Object.
 *
 * `enqueue()` persists the request to DO storage, arms a native DO alarm
 * (`setAlarm(nowMs)`), and returns immediately so HTTP callers never block on
 * multi-minute crawls or kill a pass by disconnecting. The DO `alarm()` runs
 * completely detached from any HTTP client (Cloudflare grants up to 15m wall
 * time and the Worker's configured `limits.cpuMs` = 300s CPU time per alarm).
 *
 * Storage mutations are serialized with a local semaphore that is never held
 * across `runPass()`, so `getStatus()` and `enqueue()` remain responsive while
 * a pass runs and newly queued passes are never clobbered when the active pass
 * finishes.
 */
export const createOperatorPassCoordinator = (params: {
  readonly storage: OperatorPassStorage;
  readonly now: () => Effect.Effect<number>;
  readonly runPass: (
    pass: RunningOperatorPass,
  ) => Effect.Effect<OperatorPassResultSummary, unknown>;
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

    const enqueue = (request: OperatorPassRequest): Effect.Effect<EnqueueOperatorPassResult> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const state = yield* readState();

          if (state.queued.length >= MAX_QUEUED_OPERATOR_PASSES) {
            return {
              accepted: false as const,
              reason: "queue_full" as const,
              maxQueued: MAX_QUEUED_OPERATOR_PASSES,
            };
          }

          const nowMs = yield* params.now();
          const passId = makeId(request.day, nowMs);

          const pass: QueuedOperatorPass = {
            passId,
            status: "queued",
            day: request.day,
            ...(request.sources !== undefined ? { sources: [...request.sources] } : undefined),
            ...(request.maxSources !== undefined ? { maxSources: request.maxSources } : undefined),
            republish: request.republish,
            enqueuedAt: nowMs,
          };

          const queuePosition = state.queued.length;

          yield* writeState({
            active: state.active,
            queued: [...state.queued, pass],
            recent: state.recent,
          });

          if (!isExecutingLocally) {
            const existingAlarm = yield* params.storage.getAlarm();

            if (existingAlarm === null) {
              yield* params.storage.setAlarm(nowMs);
            }
          }

          return {
            accepted: true as const,
            pass,
            queuePosition,
          };
        }),
      );

    const getStatus = (): Effect.Effect<OperatorPassStatusSnapshot> => readState();

    const alarm = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (isExecutingLocally) return;

        const startedPass = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            if (isExecutingLocally) return null;

            const state = yield* readState();
            const nowMs = yield* params.now();
            let recent = state.recent;
            let stateDirty = false;

            // If storage still holds an `active` pass while `isExecutingLocally`
            // is false, the previous DO isolate was evicted or crashed mid-pass.
            // Record the interruption honestly instead of silently re-running it.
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
                enqueuedAt: state.active.enqueuedAt,
                startedAt: state.active.startedAt,
                finishedAt: nowMs,
                error: "Operator pass interrupted before completion (isolate eviction or restart).",
              };

              recent = prependRecent(recent, interrupted);
              stateDirty = true;
            }

            const [next, ...remaining] = state.queued;

            if (!next) {
              if (stateDirty) {
                yield* writeState({ active: null, queued: [], recent });
              }

              return null;
            }

            const running: RunningOperatorPass = {
              passId: next.passId,
              status: "running",
              day: next.day,
              ...(next.sources !== undefined ? { sources: next.sources } : undefined),
              ...(next.maxSources !== undefined ? { maxSources: next.maxSources } : undefined),
              republish: next.republish,
              enqueuedAt: next.enqueuedAt,
              startedAt: nowMs,
            };

            yield* writeState({ active: running, queued: remaining, recent });
            isExecutingLocally = true;

            return running;
          }),
        );

        if (startedPass === null) return;

        let outcome:
          | { readonly ok: true; readonly result: OperatorPassResultSummary }
          | { readonly ok: false; readonly error: string } = {
          ok: false,
          error: "Operator pass terminated unexpectedly.",
        };

        yield* params.runPass(startedPass).pipe(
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
                  enqueuedAt: startedPass.enqueuedAt,
                  startedAt: startedPass.startedAt,
                  finishedAt,
                };

                const finishedRecord: RecentOperatorPass = outcome.ok
                  ? { ...baseFields, status: "completed", result: outcome.result }
                  : { ...baseFields, status: "failed", error: outcome.error };

                const nextActive =
                  fresh.active?.passId === startedPass.passId ? null : fresh.active;

                yield* writeState({
                  active: nextActive,
                  queued: fresh.queued,
                  recent: prependRecent(fresh.recent, finishedRecord),
                });

                if (fresh.queued.length > 0) {
                  yield* params.storage.setAlarm(finishedAt);
                }
              }),
            ),
          ),
        );
      });

    return { enqueue, getStatus, alarm };
  });
