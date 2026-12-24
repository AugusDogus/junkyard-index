import { Duration, Effect } from "effect";
import type { ProviderRequestGate } from "./provider-http-client";

/**
 * Human-like randomized pacing helpers for HTTP ingestion connectors.
 *
 * Replaces metronomic fixed delays with bounded jitter so sequential requests
 * within a chunk stay polite without leaving exact clockwork intervals in
 * upstream access logs.
 */

export const HUMAN_PACING_MIN_MS = 1_200;
export const HUMAN_PACING_MAX_MS = 2_800;

function jitterDelayMs(
  minMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const low = Math.max(0, Math.min(minMs, maxMs));
  const high = Math.max(low, maxMs);
  if (low === high) return Math.round(low);
  const raw = random();
  const unit = !Number.isFinite(raw) || raw <= 0 ? 0 : raw >= 1 ? 1 : raw;
  return Math.round(low + unit * (high - low));
}

export interface JitteredGateOptions {
  readonly minMs?: number;
  readonly maxMs?: number;
  readonly serialize?: boolean;
  readonly random?: () => number;
}

function jitteredGate(options: JitteredGateOptions = {}): ProviderRequestGate {
  const minMs = options.minMs ?? HUMAN_PACING_MIN_MS;
  const maxMs = options.maxMs ?? HUMAN_PACING_MAX_MS;
  const random = options.random ?? Math.random;
  const semaphore = options.serialize
    ? Effect.runSync(Effect.makeSemaphore(1))
    : null;
  const pause = Effect.suspend(() =>
    Effect.sleep(Duration.millis(jitterDelayMs(minMs, maxMs, random))),
  );
  return (request) => {
    const padded = request.pipe(Effect.ensuring(pause));
    return semaphore ? semaphore.withPermits(1)(padded) : padded;
  };
}

export const RequestPacing = {
  jitterDelayMs,
  jitteredGate,
} as const;
