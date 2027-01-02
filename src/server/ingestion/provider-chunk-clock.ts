import { CONTAINER_CHUNK_WALL_LIMIT_MS } from "@junkyard-index/inventory/chunk-limits";
import {
  Cause,
  Clock,
  Data,
  Duration,
  Effect,
  FiberRef,
  Option,
  Runtime,
} from "effect";
import type { ProviderFailure } from "./provider-failure";
import { PausedChunkWait } from "./paused-chunk-wait";

/**
 * Time accounting for one connector chunk.
 *
 * Shared provider host queues (`shared-provider-host.ts`) serialize every
 * request to a backend across all sources. Waiting for a turn does not spend
 * the chunk's work deadline, while a wall limit keeps the whole chunk safely
 * below the Worker's `CONTAINER_CHUNK_TIMEOUT_MS` (240 s) so every chunk
 * checkpoints before the request is severed. Shared host turns
 * (`sharedProviderHostTurn`) end by the chunk's turn horizon: a turn that
 * cannot arrive and finish its work in time is deferred instead, so the chunk
 * returns its last validated checkpoint rather than failing.
 */
interface ChunkClock {
  readonly startedAt: number;
  /** Provider work the chunk may do, excluding queue time. */
  readonly workLimitMs: number;
  /** Completed time during which at least one request waited for a turn. */
  queuedMs: number;
  queuedSince: number;
  waiters: number;
}

const CurrentChunkClock = FiberRef.unsafeMake<ChunkClock | null>(null);

/** Every synchronous `/crawl/chunk` run ends within this wall limit
 * (`CONTAINER_CHUNK_WALL_LIMIT_MS`, 180 s), strictly below Cloudflare's
 * `CONTAINER_CHUNK_TIMEOUT_MS` (240 s) so browser teardown, cursor packing,
 * JSON response delivery, and the Worker's R2 checkpoint write finish safely. */
export const PROVIDER_CHUNK_WALL_LIMIT = Duration.millis(
  CONTAINER_CHUNK_WALL_LIMIT_MS,
);
/** Shared host turns end this long before the wall limit, leaving time for the
 * policy gap, the lease release and the connector's own validation. */
const TURN_HORIZON_MARGIN = Duration.seconds(20);
/** Minimum provider-work window a chunk keeps after taking a scoped browser
 * lease so a late lease wait still leaves enough time before the turn horizon
 * to open the browser and checkpoint at least one page. */
const LEASE_WORK_RESERVE_MS = 90_000;

export class ProviderChunkWallTimeout extends Data.TaggedError(
  "ProviderChunkWallTimeout",
)<{ elapsedMs: number; queuedMs: number }> {
  override get message() {
    return `Provider chunk reached its ${Duration.format(PROVIDER_CHUNK_WALL_LIMIT)} step allowance after ${Math.round(this.queuedMs / 1000)} s queued for shared host turns and ${Math.round((this.elapsedMs - this.queuedMs) / 1000)} s of provider work. No advanced checkpoint was accepted; prior inventory is preserved. A request ran past its shared host turn; the step retries from the last validated checkpoint.`;
  }
}

/**
 * A shared host turn could not arrive and finish its requests before the
 * chunk's turn horizon, or a request could not end within the chunk's work
 * allowance (`allowance`, see `ProviderChunkClock.workFits`). Nothing from the
 * deferred turn or request was accepted. A chunk that already advanced returns
 * its validated checkpoint instead (`ProviderChunkClock.unlessDeferred`); a
 * chunk that has not is deferred as a whole and the source retries the same
 * cursor.
 */
export class ProviderTurnDeferred extends Data.TaggedError(
  "ProviderTurnDeferred",
)<{
  host: string;
  stage: "wait" | "work" | "allowance";
  elapsedMs: number;
  queuedMs: number;
}> {
  override get message() {
    const time = `${Math.round(this.elapsedMs / 1000)} s elapsed, ${Math.round(this.queuedMs / 1000)} s queued`;
    if (this.stage === "allowance")
      return `${this.host} request was not sent because it could not end within this chunk's remaining work allowance (${time}). Nothing from it was accepted and the last validated checkpoint is preserved; the next chunk sends it.`;
    return `${this.host} shared host turn ${this.stage === "wait" ? "did not arrive" : "did not finish"} before this chunk's ${Duration.format(PROVIDER_CHUNK_WALL_LIMIT)} step allowance (${time}). The queue is too deep for another turn in this step, so nothing from that turn was accepted and the last validated checkpoint is preserved.`;
  }
}

/**
 * A provider refused new work because a concurrency, capacity or credit
 * limit is in use, such as a browser service's concurrent session cap or
 * spent monthly credit. Nothing from the
 * chunk was accepted, so the source retries the same cursor after its usual
 * deferral delay.
 */
export class ProviderCapacityDeferred extends Data.TaggedError(
  "ProviderCapacityDeferred",
)<{ provider: string; detail: string }> {
  override get message() {
    return `${this.provider} refused new work because a concurrency, capacity or credit limit is in use: ${this.detail} Nothing from this chunk was accepted and the last validated checkpoint is preserved; the source retries this chunk after its deferral delay.`;
  }
}

/**
 * Structured HTTP diagnostic captured when a request defers a chunk.
 * Preserves the exact HTTP status (or `"timeout"`), raw `Retry-After` header
 * value (or `null`), and measured request elapsed time in milliseconds.
 */
export type ProviderDeferralDiagnostic = {
  readonly status: number | "timeout";
  readonly retryAfter: string | null;
  readonly elapsedMs: number;
};

/**
 * Classifies whether a chunk deferral came from a real server refusal
 * (HTTP 403/429, WAF challenge, or capacity refusal) that must back off with
 * shared-origin storm escalation, or a transient failure (timeout / 5xx).
 */
export type ProviderDeferralKind = "refusal" | "transient";

/**
 * A provider cannot be read consistently yet: its host is challenging this
 * client for a while, or public views it publishes separately have not caught
 * up with each other. Nothing from the chunk was accepted, so the source
 * retries the same cursor after its usual deferral delay.
 */
export class ProviderNotReadyDeferred extends Data.TaggedError(
  "ProviderNotReadyDeferred",
)<{
  provider: string;
  detail: string;
  cooldown?: DeferralCooldown;
  diagnostic?: ProviderDeferralDiagnostic;
  kind?: ProviderDeferralKind;
}> {
  override get message() {
    return `${this.provider} is not ready to be read: ${this.detail} Nothing from this chunk was accepted and the last validated checkpoint is preserved; the source retries this chunk after its deferral delay.`;
  }
}

/**
 * How a source waits out a deferred chunk: the pause before it first retries
 * the chunk, whether each further deferral in a row doubles that pause, and
 * how long it keeps deferring with no chunk advancing before it fails for
 * this attempt. The last retry falls at the limit, so a doubled pause never
 * skips it. Data only, so the workflow sandbox reads it from the chunk result.
 */
export type DeferralCooldown = {
  readonly delayMs: number;
  readonly doubling: boolean;
  readonly limitMs: number;
};

/** A deferral's cooldown with the wait its provider asked for (Retry-After,
 * or 0). No retry comes sooner than `retryAfterMs`. */
export type DeferralWait = DeferralCooldown & { readonly retryAfterMs: number };

const minutes = (ms: number) => Math.round(ms / 60_000);

/**
 * A provider refused a request (`ProviderFailure` HTTP 429 or 5xx) or did not
 * answer it in time, in a way the request's client defers instead of failing:
 * a Retry-After longer than the client waits in place, or a refusal or
 * timeout that outlasted its in-place retries. The client that knows the
 * cause sets `cooldown`; the source waits at least the provider's
 * Retry-After. Nothing from the chunk was accepted.
 */
export class ProviderRefusedDeferred extends Data.TaggedError(
  "ProviderRefusedDeferred",
)<{
  failure: ProviderFailure;
  cooldown: DeferralCooldown;
  diagnostic?: ProviderDeferralDiagnostic;
}> {
  /** The cooldown with the provider's Retry-After. */
  get wait(): DeferralWait {
    return {
      ...this.cooldown,
      retryAfterMs: this.failure.refusal?.retryAfterMs ?? 0,
    };
  }

  /** Without the cooldown: a connector that wraps this deferral in its own
   * error fails the chunk for a step retry instead of waiting it out. */
  override get message() {
    return `${this.failure.message}. Nothing from this chunk was accepted and the last validated checkpoint is preserved.`;
  }
}

/** Why a chunk returned without work: no shared host turn in time, no
 * provider capacity, a provider not ready to be read, or a provider refusal.
 * Either way its cursor is retried later. */
export type ProviderChunkDeferral =
  | ProviderTurnDeferred
  | ProviderCapacityDeferred
  | ProviderNotReadyDeferred
  | ProviderRefusedDeferred;

const isDeferral = (error: unknown): error is ProviderChunkDeferral =>
  error instanceof ProviderTurnDeferred ||
  error instanceof ProviderCapacityDeferred ||
  error instanceof ProviderNotReadyDeferred ||
  error instanceof ProviderRefusedDeferred;

const queuedMs = (clock: ChunkClock, now: number) =>
  clock.queuedMs + (clock.waiters > 0 ? now - clock.queuedSince : 0);

export const ProviderChunkClock = {
  /**
   * Like `Effect.timeoutFail`, but `duration` bounds only the chunk's own work:
   * time spent waiting for a shared provider host turn does not count. The
   * whole chunk still fails with `ProviderChunkWallTimeout` once it reaches
   * `PROVIDER_CHUNK_WALL_LIMIT` of wall time, which shared host turns avoid by
   * ending at the chunk's turn horizon.
   */
  deadline:
    <E2>(options: { duration: Duration.DurationInput; onTimeout: () => E2 }) =>
    <A, E, R>(
      chunk: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | E2 | ProviderChunkWallTimeout, R> =>
      Effect.gen(function* () {
        const wallLimit = Duration.toMillis(PROVIDER_CHUNK_WALL_LIMIT);
        const workLimit = Math.min(Duration.toMillis(options.duration), wallLimit);
        const clock: ChunkClock = {
          startedAt: yield* Clock.currentTimeMillis,
          workLimitMs: workLimit,
          queuedMs: 0,
          queuedSince: 0,
          waiters: 0,
        };
        const watch = Effect.gen(function* () {
          while (true) {
            const now = yield* Clock.currentTimeMillis;
            const elapsed = now - clock.startedAt;
            const queued = queuedMs(clock, now);
            if (elapsed - queued >= workLimit)
              return yield* Effect.fail(options.onTimeout());
            if (elapsed >= wallLimit)
              return yield* new ProviderChunkWallTimeout({
                elapsedMs: elapsed,
                queuedMs: queued,
              });
            yield* Effect.sleep(
              Math.min(workLimit - (elapsed - queued), wallLimit - elapsed),
            );
          }
        });
        return yield* Effect.raceFirst(
          Effect.locally(chunk, CurrentChunkClock, clock),
          watch,
        );
      }),

  /** Marks `wait` as time queued for a shared host turn. Overlapping waits in
   * one chunk count once. Outside a chunk deadline this is `wait` unchanged. */
  queued: <A, E, R>(wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(FiberRef.get(CurrentChunkClock), (clock) =>
      clock === null
        ? wait
        : Effect.acquireUseRelease(
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              Effect.sync(() => {
                if (clock.waiters++ === 0) clock.queuedSince = now;
              }),
            ),
            () => wait,
            () =>
              Effect.flatMap(Clock.currentTimeMillis, (now) =>
                Effect.sync(() => {
                  if (--clock.waiters === 0)
                    clock.queuedMs += now - clock.queuedSince;
                }),
              ),
          ),
    ),

  /** The clock time by which a shared host turn in the current chunk must
   * finish, or none outside a chunk deadline. */
  turnHorizon: Effect.map(FiberRef.get(CurrentChunkClock), (clock) =>
    clock === null
      ? Option.none<number>()
      : Option.some(
          clock.startedAt +
            Duration.toMillis(PROVIDER_CHUNK_WALL_LIMIT) -
            Duration.toMillis(TURN_HORIZON_MARGIN),
        ),
  ),

  /** The latest clock time at which the current chunk may take a lease it
   * keeps until it ends: enough of its remaining work allowance (up to
   * `LEASE_WORK_RESERVE_MS`) still ends by the turn horizon, so the lease
   * never opens a browser too late to make progress before the wall limit.
   * Time spent waiting for the lease is queue time and leaves remaining work
   * unchanged. None outside a chunk deadline. */
  leaseHorizon: Effect.flatMap(FiberRef.get(CurrentChunkClock), (clock) =>
    clock === null
      ? Effect.succeed(Option.none<number>())
      : Effect.map(Clock.currentTimeMillis, (now) => {
          const turnHorizonMs =
            clock.startedAt +
            Duration.toMillis(PROVIDER_CHUNK_WALL_LIMIT) -
            Duration.toMillis(TURN_HORIZON_MARGIN);
          const remainingWork = Math.max(
            0,
            clock.workLimitMs - (now - clock.startedAt - queuedMs(clock, now)),
          );
          return Option.some(
            turnHorizonMs - Math.min(remainingWork, LEASE_WORK_RESERVE_MS),
          );
        }),
  ),

  /** Whether work taking up to `ms` from now ends by the chunk's turn
   * horizon. Requests outside a shared host turn that follow a late turn check
   * this first. Outside a chunk deadline everything fits. */
  fits: (ms: number): Effect.Effect<boolean> =>
    Effect.flatMap(
      ProviderChunkClock.turnHorizon,
      Option.match({
        onNone: () => Effect.succeed(true),
        onSome: (horizon) =>
          Effect.map(Clock.currentTimeMillis, (now) => now + ms <= horizon),
      }),
    ),

  /** The current chunk's remaining work allowance in ms, excluding time
   * queued for shared host turns and leases, bounded by remaining wall time
   * before `PROVIDER_CHUNK_WALL_LIMIT`, or none outside a chunk deadline. */
  workLeft: Effect.flatMap(FiberRef.get(CurrentChunkClock), (clock) =>
    clock === null
      ? Effect.succeed(Option.none<number>())
      : Effect.map(Clock.currentTimeMillis, (now) => {
          const elapsed = now - clock.startedAt;
          const workRemaining =
            clock.workLimitMs - (elapsed - queuedMs(clock, now));
          const wallRemaining =
            Duration.toMillis(PROVIDER_CHUNK_WALL_LIMIT) - elapsed;
          return Option.some(Math.min(workRemaining, wallRemaining));
        }),
  ),

  /** Whether work taking up to `ms` from now ends within both the chunk's work
   * deadline (excluding queue time) and `PROVIDER_CHUNK_WALL_LIMIT`. A request
   * that would otherwise fail the chunk at that deadline checks this first and
   * defers with stage `allowance` instead. Outside a chunk deadline everything
   * fits. */
  workFits: (ms: number): Effect.Effect<boolean> =>
    Effect.flatMap(FiberRef.get(CurrentChunkClock), (clock) =>
      clock === null
        ? Effect.succeed(true)
        : Effect.map(Clock.currentTimeMillis, (now) => {
            const elapsed = now - clock.startedAt;
            const workRemaining =
              clock.workLimitMs - (elapsed - queuedMs(clock, now));
            const wallRemaining =
              Duration.toMillis(PROVIDER_CHUNK_WALL_LIMIT) - elapsed;
            return Math.min(workRemaining, wallRemaining) >= ms;
          }),
    ),

  /** A deferral describing the current chunk's elapsed and queued time. */
  deferred: (host: string, stage: ProviderTurnDeferred["stage"]) =>
    Effect.flatMap(FiberRef.get(CurrentChunkClock), (clock) =>
      Effect.map(
        Clock.currentTimeMillis,
        (now) =>
          new ProviderTurnDeferred({
            host,
            stage,
            elapsedMs: clock === null ? 0 : now - clock.startedAt,
            queuedMs: clock === null ? 0 : queuedMs(clock, now),
          }),
      ),
    ),

  /**
   * For a request site where the chunk can stop and return a validated
   * checkpoint: any deferral (turn, capacity, not ready or refused) becomes
   * `Option.none()` once the chunk has `advanced`, and the caller returns its
   * checkpoint without the request; the next chunk resends it. A refusal
   * records its wait (`PausedChunkWait`), so the source waits it out before
   * that chunk. Before any advance the deferral still fails, deferring the
   * whole chunk.
   */
  unlessDeferred:
    (advanced: boolean) =>
    <A, E, R>(
      request: Effect.Effect<A, E, R>,
    ): Effect.Effect<Option.Option<A>, E, R> =>
      request.pipe(
        Effect.map(Option.some),
        // A predicate, not a refinement: before an advance the deferral is
        // still a failure of this effect.
        Effect.catchIf(
          (error: E): boolean => advanced && isDeferral(error),
          (error) =>
            Effect.gen(function* () {
              const cooldown = isDeferral(error)
                ? ProviderChunkClock.cooldownOf(error)
                : null;
              const diagnostic = isDeferral(error)
                ? ProviderChunkClock.diagnosticOf(error)
                : null;
              const kind: ProviderDeferralKind =
                isDeferral(error) &&
                !ProviderChunkClock.isServerRefusalDeferral(error)
                  ? "transient"
                  : "refusal";
              if (error instanceof ProviderRefusedDeferred) {
                yield* PausedChunkWait.record({
                  message: error.failure.message,
                  cooldown: error.wait,
                  ...(diagnostic ? { diagnostic } : {}),
                  kind,
                });
                yield* Effect.logWarning(
                  `${error.failure.message}. Returning this chunk's validated checkpoint; the source waits out this refusal before the next chunk resends this request.`,
                );
              } else if (cooldown !== null && isDeferral(error)) {
                yield* PausedChunkWait.record({
                  message: error.message,
                  cooldown,
                  ...(diagnostic ? { diagnostic } : {}),
                  kind,
                });
                yield* Effect.logWarning(
                  `${error.message} Returning this chunk's validated checkpoint; the source waits out this cooldown before the next chunk resends this request.`,
                );
              } else
                yield* Effect.logWarning(
                  `${isDeferral(error) ? error.message : String(error)} Returning this chunk's validated checkpoint so the next chunk resends this request.`,
                );
              return Option.none<A>();
            }),
        ),
      ),

  /** The message of a chunk that `deferral` deferred, with the cooldown a
   * refusal asks for. */
  deferredChunkMessage: (deferral: ProviderChunkDeferral): string => {
    if (!(deferral instanceof ProviderRefusedDeferred)) return deferral.message;
    const wait = deferral.wait;
    return `${deferral.message} The source retries this chunk after at least ${minutes(Math.max(wait.delayMs, wait.retryAfterMs))} minutes${wait.doubling ? ", doubling the pause while it keeps deferring," : ""} and stops for this attempt once no chunk has advanced for ${minutes(wait.limitMs)} minutes.`;
  },

  /** The cooldown a deferral asks for, or null for the source's default
   * pause and limit. */
  cooldownOf: (deferral: ProviderChunkDeferral): DeferralWait | null =>
    deferral instanceof ProviderRefusedDeferred
      ? deferral.wait
      : deferral instanceof ProviderNotReadyDeferred && deferral.cooldown
        ? { ...deferral.cooldown, retryAfterMs: 0 }
        : null,

  /** Structured HTTP diagnostic (status or `"timeout"`, raw Retry-After header,
   * elapsed time) captured for `deferral`, or null when unavailable. */
  diagnosticOf: (
    deferral: ProviderChunkDeferral,
  ): ProviderDeferralDiagnostic | null => {
    if (deferral instanceof ProviderRefusedDeferred) {
      if (deferral.diagnostic !== undefined) return deferral.diagnostic;
      const fault = deferral.failure.fault;
      if (fault.kind === "timeout") {
        return {
          status: "timeout",
          retryAfter: null,
          elapsedMs: fault.afterMs,
        };
      }
      if (
        fault.kind === "rate-limited" ||
        fault.kind === "origin-unavailable"
      ) {
        return {
          status: fault.status,
          retryAfter:
            fault.retryAfterMs === null
              ? null
              : String(Math.ceil(fault.retryAfterMs / 1000)),
          elapsedMs: 0,
        };
      }
      return null;
    }
    if (deferral instanceof ProviderNotReadyDeferred) {
      return deferral.diagnostic ?? null;
    }
    if (deferral instanceof ProviderTurnDeferred) {
      return {
        status: "timeout",
        retryAfter: null,
        elapsedMs: Math.max(0, Math.round(deferral.elapsedMs)),
      };
    }
    return null;
  },

  /** True when `deferral` happened because the connector's own chunk work
   * allowance was too small for the next request, not because the upstream
   * server refused or errored. */
  isWorkAllowanceDeferral: (deferral: ProviderChunkDeferral): boolean =>
    deferral instanceof ProviderTurnDeferred && deferral.stage === "allowance",

  /** True when `deferral` represents a real upstream server refusal (HTTP 403/429,
   * WAF challenge, or capacity refusal) that must keep full refusal backoff and
   * shared-origin storm escalation. False for transient timeouts, 5xx origin
   * outages, and local host-turn deferrals. */
  isServerRefusalDeferral: (deferral: ProviderChunkDeferral): boolean => {
    if (deferral instanceof ProviderRefusedDeferred) {
      return deferral.failure.fault.kind === "rate-limited";
    }
    if (deferral instanceof ProviderNotReadyDeferred) {
      if (deferral.kind !== undefined) return deferral.kind === "refusal";
      if (deferral.diagnostic !== undefined) {
        return (
          deferral.diagnostic.status === 403 ||
          deferral.diagnostic.status === 429
        );
      }
      return true;
    }
    if (deferral instanceof ProviderCapacityDeferred) {
      return true;
    }
    return false;
  },

  /** Compact human-readable diagnostic string for logs, warnings, and errors. */
  formatDiagnostic: (diagnostic: ProviderDeferralDiagnostic): string =>
    `deferral(status=${diagnostic.status}, retry-after=${diagnostic.retryAfter ?? "null"}, elapsedMs=${Math.max(0, Math.round(diagnostic.elapsedMs))})`,

  /** Whether `error` defers the chunk rather than failing it. Connectors that
   * wrap their failures keep a deferral as it is. */
  isDeferral,

  /**
   * `Effect.mapError(wrap)` for a connector that wraps its failures in its
   * own provider error: a deferral is kept as it is, so it still defers the
   * chunk (`deferralOf`) or returns an advanced chunk's checkpoint
   * (`unlessDeferred`) instead of failing it.
   */
  wrapFailure:
    <E, E2>(wrap: (cause: E) => E2) =>
    <A, R>(
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E2 | ProviderChunkDeferral, R> =>
      Effect.mapError(effect, (cause) =>
        isDeferral(cause) ? cause : wrap(cause),
      ),

  /**
   * The deferral that failed a chunk run with `Effect.runPromise`, if that is
   * why it failed. Only a deferral that is the chunk's own failure counts; one
   * wrapped inside a provider error is a provider failure.
   */
  deferralOf: (error: unknown): ProviderChunkDeferral | null => {
    if (isDeferral(error)) return error;
    if (!Runtime.isFiberFailure(error)) return null;
    const failures = [...Cause.failures(error[Runtime.FiberFailureCauseId])];
    const deferral = failures[0];
    return failures.length === 1 && isDeferral(deferral) ? deferral : null;
  },
} as const;
