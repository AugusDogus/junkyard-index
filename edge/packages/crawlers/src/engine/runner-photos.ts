import { Effect, Result } from "effect";
import type { ResolvedEngineLimits } from "./limits.ts";
import {
  formatUtcMonth,
  isPhotoMirrorTransportError,
  type EnginePhotoMirror,
} from "./photo-mirror.ts";
import type {
  EngineCounts,
  HeldYardRecord,
  PendingPhotoMirrorEntry,
  PhotoCircuitState,
  StagedVehicleEntry,
} from "./progress.ts";
import { TransportFailure, type ChunkTransportSession } from "./transport.ts";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export type PhotoCircuitKind = "head" | "mirror";

export interface PhotoDiagnosticSummary {
  total: number;
  readonly byReason: Map<string, number>;
  readonly samples: string[];
}

export interface PhotoRunnerState {
  readonly heldYards: readonly HeldYardRecord[];
  readonly stagedVehicles: StagedVehicleEntry[];
  readonly pendingPhotoMirrors: PendingPhotoMirrorEntry[];
  readonly photoCheckFailures: Map<string, PhotoDiagnosticSummary>;
  readonly photoMirrorWarnings: Map<string, PhotoDiagnosticSummary>;
  readonly photoCircuitByKey: Record<string, PhotoCircuitState>;
  readonly counts: Mutable<EngineCounts>;
  pagesExecutedThisChunk: number;
  photoMirrorsExecutedThisChunk: number;
}

const MAX_DIAGNOSTIC_SAMPLES = 3;

const circuitKey = (kind: PhotoCircuitKind, yardCode: string): string => `${kind}::${yardCode}`;

export function isPhotoCircuitTripped(
  photoCircuitByKey: Readonly<Record<string, PhotoCircuitState>>,
  kind: PhotoCircuitKind,
  yardCode: string,
): boolean {
  return photoCircuitByKey[circuitKey(kind, yardCode)]?.tripped === true;
}

export function recordPhotoCircuitSuccess(
  photoCircuitByKey: Record<string, PhotoCircuitState>,
  kind: PhotoCircuitKind,
  yardCode: string,
): void {
  const key = circuitKey(kind, yardCode);
  const prev = photoCircuitByKey[key];

  if (prev === undefined || prev.tripped) return;

  delete photoCircuitByKey[key];
}

export function recordPhotoCircuitFailure(
  photoCircuitByKey: Record<string, PhotoCircuitState>,
  kind: PhotoCircuitKind,
  yardCode: string,
  threshold: number,
  emitWarning: (warning: string) => void,
): void {
  const key = circuitKey(kind, yardCode);
  const prev = photoCircuitByKey[key];

  if (prev?.tripped === true) return;

  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
  const tripped = consecutiveFailures >= threshold;
  photoCircuitByKey[key] = { consecutiveFailures, tripped };

  if (tripped) {
    const label = kind === "head" ? "HEAD photo checks" : "photo mirrors";

    emitWarning(
      `Photo ${kind === "head" ? "HEAD" : "mirror"} circuit breaker tripped for ${yardCode} after ${consecutiveFailures} consecutive timeouts/transport errors; short-circuiting remaining ${label} for this run.`,
    );
  }
}

export function recordPhotoDiagnosticSummary(
  bucket: Map<string, PhotoDiagnosticSummary>,
  yardCode: string,
  reasonKey: string,
  sample: string,
): void {
  let summary = bucket.get(yardCode);

  if (summary === undefined) {
    summary = { total: 0, byReason: new Map(), samples: [] };
    bucket.set(yardCode, summary);
  }

  summary.total += 1;
  summary.byReason.set(reasonKey, (summary.byReason.get(reasonKey) ?? 0) + 1);

  if (summary.samples.length < MAX_DIAGNOSTIC_SAMPLES) {
    summary.samples.push(sample);
  }
}

function flushSummaryBucket(
  bucket: Map<string, PhotoDiagnosticSummary>,
  prefix: string,
  emitWarning: (warning: string) => void,
): void {
  if (bucket.size === 0) return;

  for (const [yardCode, summary] of [...bucket.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const breakdown = [...summary.byReason.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `${kind}=${count}`)
      .join(", ");

    emitWarning(
      `${prefix} for ${yardCode}: ${summary.total} failed (${breakdown}); published with fallback photo (samples: ${summary.samples.join("; ")}).`,
    );
  }

  bucket.clear();
}

export function flushPhotoDiagnosticWarnings(
  state: Pick<PhotoRunnerState, "photoCheckFailures" | "photoMirrorWarnings">,
  emitWarning: (warning: string) => void,
): void {
  flushSummaryBucket(state.photoCheckFailures, "Non-fatal HEAD photo-check misses", emitWarning);
  flushSummaryBucket(state.photoMirrorWarnings, "Non-fatal photo-mirror failures", emitWarning);
}

export function classifyPhotoHeadFailure(err: TransportFailure) {
  if (TransportFailure.$is("HttpError")(err)) {
    return err.status >= 200 && err.status < 300
      ? { reasonKey: "bad-content-type", status: 0, detail: err.detail }
      : { reasonKey: `http-${err.status}`, status: err.status, detail: err.detail };
  }

  if (TransportFailure.$is("RateLimited")(err)) {
    return { reasonKey: "rate-limited-429", status: 429, detail: err.detail };
  }

  if (TransportFailure.$is("Challenge")(err)) {
    return { reasonKey: "challenge-403", status: 403, detail: err.detail };
  }

  if (TransportFailure.$is("Timeout")(err)) {
    return { reasonKey: "timeout", status: 0, detail: err.detail };
  }

  if (TransportFailure.$is("TruncatedBody")(err)) {
    return { reasonKey: "truncated-body", status: 0, detail: err.detail };
  }

  if (TransportFailure.$is("ChunkWallBudgetExceeded")(err)) {
    return { reasonKey: "wall-budget-exhausted", status: 0, detail: err.detail };
  }

  return { reasonKey: "network-error", status: 0, detail: err.detail };
}

export function isPhotoHeadTransportFailure(err: TransportFailure): boolean {
  return (
    TransportFailure.$is("Timeout")(err) ||
    TransportFailure.$is("NetworkError")(err) ||
    TransportFailure.$is("ChunkWallBudgetExceeded")(err) ||
    TransportFailure.$is("RateLimited")(err) ||
    (TransportFailure.$is("HttpError")(err) && err.status >= 500 && err.status < 600)
  );
}

export interface PhotoMirrorDrainContext {
  readonly state: PhotoRunnerState;
  readonly limits: ResolvedEngineLimits;
  readonly session: ChunkTransportSession;
  readonly photoMirror?: EnginePhotoMirror | undefined;
  readonly now: () => number;
  readonly sleep: (ms: number) => Effect.Effect<void>;
  readonly emitWarning: (warning: string) => void;
}

/**
 * Mirrors queued photos in bounded, spaced, timeout-guarded batches within the
 * active chunk wall budget so large first copies checkpoint cleanly across chunks.
 */
export function drainPendingPhotoMirrors(
  ctx: PhotoMirrorDrainContext,
): Effect.Effect<"drained" | "continue-chunk"> {
  return Effect.gen(function* () {
    const { state, limits, session } = ctx;
    const currentMonth = formatUtcMonth(ctx.now());

    const remainingBudgetMs = () => limits.chunkWorkBudgetMs - (ctx.now() - session.chunkStartedAt);

    while (state.pendingPhotoMirrors.length > 0) {
      const next = state.pendingPhotoMirrors[0];

      if (next === undefined) break;

      const nextYardCode = next.vehicle.locationCode;

      if (state.heldYards.some((h) => h.yardCode === nextYardCode)) {
        state.pendingPhotoMirrors.shift();
        continue;
      }

      if (
        ctx.photoMirror === undefined ||
        isPhotoCircuitTripped(state.photoCircuitByKey, "mirror", nextYardCode)
      ) {
        state.pendingPhotoMirrors.shift();
        state.stagedVehicles.push({
          identityKey: next.identityKey,
          pageKey: next.pageKey,
          partKey: next.partKey,
          vehicle: next.vehicle,
        });
        state.counts.accepted += 1;
        continue;
      }

      if (state.photoMirrorsExecutedThisChunk >= limits.maxPhotoMirrorsPerChunk) {
        return "continue-chunk" as const;
      }

      const remBeforeSpacing = remainingBudgetMs();

      const hasDoneWork =
        state.pagesExecutedThisChunk > 0 || state.photoMirrorsExecutedThisChunk > 0;

      if (
        remBeforeSpacing <= 0 ||
        (hasDoneWork && remBeforeSpacing <= limits.photoMirrorTimeoutMs)
      ) {
        return "continue-chunk" as const;
      }

      if (limits.photoMirrorSpacingMs > 0 && session.lastPhotoMirrorAt !== null) {
        const elapsedSinceLast = ctx.now() - session.lastPhotoMirrorAt;
        const waitMs = limits.photoMirrorSpacingMs - elapsedSinceLast;

        if (waitMs > 0) {
          if (
            waitMs >= remBeforeSpacing ||
            (hasDoneWork && remBeforeSpacing - waitMs <= limits.photoMirrorTimeoutMs)
          ) {
            return "continue-chunk" as const;
          }

          yield* ctx.sleep(waitMs);
        }
      }

      const rem = remainingBudgetMs();

      if (rem <= 0 || (hasDoneWork && rem <= limits.photoMirrorTimeoutMs)) {
        return "continue-chunk" as const;
      }

      const item = state.pendingPhotoMirrors.shift();

      if (item === undefined) break;

      session.lastPhotoMirrorAt = ctx.now();
      const perPhotoTimeoutMs = Math.min(limits.photoMirrorTimeoutMs, rem);

      const mirrored = yield* Effect.result(
        ctx.photoMirror.preserve(item.photoMirror, currentMonth, {
          timeoutMs: perPhotoTimeoutMs,
        }),
      );

      state.photoMirrorsExecutedThisChunk += 1;
      let finalVehicle = item.vehicle;
      const yardCode = item.vehicle.locationCode;

      if (Result.isFailure(mirrored)) {
        recordPhotoDiagnosticSummary(
          state.photoMirrorWarnings,
          yardCode,
          "error",
          `${item.identityKey}: ${mirrored.failure.message}`,
        );

        if (isPhotoMirrorTransportError(mirrored.failure)) {
          recordPhotoCircuitFailure(
            state.photoCircuitByKey,
            "mirror",
            yardCode,
            limits.photoCircuitBreakerThreshold,
            ctx.emitWarning,
          );
        } else {
          recordPhotoCircuitSuccess(state.photoCircuitByKey, "mirror", yardCode);
        }
      } else {
        recordPhotoCircuitSuccess(state.photoCircuitByKey, "mirror", yardCode);

        if (mirrored.success.kind === "preserved") {
          finalVehicle = { ...item.vehicle, imageUrl: mirrored.success.imageUrl };
        } else if (mirrored.success.kind === "oversized") {
          recordPhotoDiagnosticSummary(
            state.photoMirrorWarnings,
            yardCode,
            "oversized",
            `${item.identityKey}: ${mirrored.success.detail}`,
          );
        } else {
          recordPhotoDiagnosticSummary(
            state.photoMirrorWarnings,
            yardCode,
            "missing",
            `${item.identityKey}: missing`,
          );
        }
      }

      state.stagedVehicles.push({
        identityKey: item.identityKey,
        pageKey: item.pageKey,
        partKey: item.partKey,
        vehicle: finalVehicle,
      });
      state.counts.accepted += 1;
    }

    return "drained" as const;
  });
}
