import { Data, Effect } from "effect";
import type { LimitOverrideError } from "./limits.ts";
import type { PartStoreError } from "./progress.ts";
import type { JsonValue, SourceDefinition } from "./public.ts";
import { replayRecordedRun, type RecordedRun, type ReplayResult } from "./replay.ts";
import type { PriorRunSnapshot } from "./runner.ts";
import type { FetchLike } from "./transport.ts";

/**
 * Test-only deterministic fault injection harness over `replayRecordedRun`.
 * Kept out of production `replay.ts` so production replay stays small and strict.
 */
export type FaultScenario = Data.TaggedEnum<{
  readonly Timeout: { readonly atPageSeq: number; readonly repeatCount?: number | undefined };
  readonly HttpStatus: {
    readonly atPageSeq: number;
    readonly status: 403 | 404 | 429 | 500 | 502 | 503 | 504;
    readonly retryAfter?: string | undefined;
    readonly repeatCount?: number | undefined;
  };
  readonly TruncatedBody: { readonly atPageSeq: number; readonly truncateAtBytes: number };
  readonly ExpiredProgress: {
    readonly afterChunkIdx: number;
    readonly advanceClockMs: number;
    readonly secondExpiryAfterChunkIdx?: number | undefined;
  };
  readonly FreshContainerEveryPage: {};
  readonly ChangedSecondRead: {
    readonly urlContains: string;
    readonly transformBody: (bodyText: string, url: string) => string;
  };
  readonly CachedEmptyPage: {
    readonly atPageSeq: number;
    readonly cfCacheStatus: string | null;
    readonly ageSeconds: number | null;
    readonly emptyBody: string;
    readonly persistOnUncachedRetry?: boolean | undefined;
  };
}>;

export const FaultScenario = Data.taggedEnum<FaultScenario>();

export function replayWithFaults<TRow, TState extends JsonValue | undefined>(input: {
  readonly definition: SourceDefinition<TRow, TState>;
  readonly recording: RecordedRun;
  readonly faults?: readonly FaultScenario[] | undefined;
  readonly priorState?: PriorRunSnapshot | undefined;
  readonly baseTimeMs?: number | undefined;
  readonly maxChunks?: number | undefined;
  readonly maxTransientAdvances?: number | undefined;
}): Effect.Effect<ReplayResult, LimitOverrideError | PartStoreError> {
  const faults = input.faults ?? [];

  const freshContainerEveryPage = faults.some((f) =>
    FaultScenario.$is("FreshContainerEveryPage")(f),
  );

  const expiryFault = faults.find((f) => FaultScenario.$is("ExpiredProgress")(f));

  const effectiveDefinition: SourceDefinition<TRow, TState> = freshContainerEveryPage
    ? {
        ...input.definition,
        site: {
          ...input.definition.site,
          limits: {
            ...input.definition.site.limits,
            maxPagesPerChunk: {
              value: 1,
              reason: "FreshContainerEveryPage fault forces fresh container every page boundary.",
            },
          },
        },
      }
    : input.definition;

  let seqCounter = 0;
  let lastFailedKey: string | null = null;
  let lastFailedSeq = 0;
  const faultCounts = new Map<number, number>();
  const urlReadCounts = new Map<string, number>();
  let firstExpiryDone = false;
  let secondExpiryDone = false;

  const wrapFetch = (baseFetch: FetchLike): FetchLike => {
    return async (target, init) => {
      const url = target instanceof URL ? target.href : target;
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const isUncachedRetry = headers.get("cache-control") === "no-cache";
      const reqKey = `${method}::${url}::${init?.body ? String(init.body) : ""}`;
      const isRetry = lastFailedKey !== null && lastFailedKey === reqKey;

      const currentSeq = isUncachedRetry
        ? Math.max(0, seqCounter - 1)
        : isRetry
          ? lastFailedSeq
          : seqCounter++;

      for (let i = 0; i < faults.length; i += 1) {
        const fault = faults[i];

        if (fault === undefined) continue;

        if (FaultScenario.$is("Timeout")(fault) && fault.atPageSeq === currentSeq) {
          const fired = faultCounts.get(i) ?? 0;

          if (fired < (fault.repeatCount ?? 10)) {
            faultCounts.set(i, fired + 1);
            lastFailedKey = reqKey;
            lastFailedSeq = currentSeq;
            throw new Error(`Injected timeout at pageSeq ${currentSeq}.`);
          }
        }

        if (FaultScenario.$is("HttpStatus")(fault) && fault.atPageSeq === currentSeq) {
          const fired = faultCounts.get(i) ?? 0;

          if (fired < (fault.repeatCount ?? 10)) {
            faultCounts.set(i, fired + 1);
            lastFailedKey = reqKey;
            lastFailedSeq = currentSeq;
            const resHeaders = new Headers({ "content-type": "application/json" });

            if (fault.retryAfter !== undefined) resHeaders.set("retry-after", fault.retryAfter);

            return new Response("", { status: fault.status, headers: resHeaders });
          }
        }

        if (FaultScenario.$is("TruncatedBody")(fault) && fault.atPageSeq === currentSeq) {
          const resHeaders = new Headers({
            "content-type": "application/json",
            "content-length": String(fault.truncateAtBytes),
          });

          // Exceed engine body limit or deliver oversized payload for truncation test
          const oversized = "x".repeat(fault.truncateAtBytes);

          return new Response(oversized, { status: 200, headers: resHeaders });
        }

        if (FaultScenario.$is("CachedEmptyPage")(fault) && fault.atPageSeq === currentSeq) {
          if (!isUncachedRetry || fault.persistOnUncachedRetry === true) {
            const resHeaders = new Headers({ "content-type": "application/json" });

            if (fault.cfCacheStatus !== null)
              resHeaders.set("cf-cache-status", fault.cfCacheStatus);

            if (fault.ageSeconds !== null) resHeaders.set("age", String(fault.ageSeconds));

            return new Response(fault.emptyBody, { status: 200, headers: resHeaders });
          }
        }
      }

      lastFailedKey = null;
      const response = await baseFetch(target, init);
      const count = (urlReadCounts.get(url) ?? 0) + 1;
      urlReadCounts.set(url, count);

      if (count >= 2) {
        const changeFault = faults.find(
          (f) => FaultScenario.$is("ChangedSecondRead")(f) && url.includes(f.urlContains),
        );

        if (changeFault !== undefined && FaultScenario.$is("ChangedSecondRead")(changeFault)) {
          const text = await response.text();
          const mutated = changeFault.transformBody(text, url);

          return new Response(mutated, {
            status: response.status,
            headers: response.headers,
          });
        }
      }

      return response;
    };
  };

  return replayRecordedRun({
    definition: effectiveDefinition,
    recording: input.recording,
    priorState: input.priorState,
    baseTimeMs: input.baseTimeMs,
    maxChunks: input.maxChunks,
    maxTransientAdvances: input.maxTransientAdvances,
    wrapFetch,
    onBeforeChunk: (chunkIdx, clockMs) => {
      if (expiryFault !== undefined && FaultScenario.$is("ExpiredProgress")(expiryFault)) {
        if (!firstExpiryDone && chunkIdx === expiryFault.afterChunkIdx) {
          firstExpiryDone = true;

          return clockMs + expiryFault.advanceClockMs;
        }

        if (
          firstExpiryDone &&
          !secondExpiryDone &&
          expiryFault.secondExpiryAfterChunkIdx !== undefined &&
          chunkIdx === expiryFault.secondExpiryAfterChunkIdx
        ) {
          secondExpiryDone = true;

          return clockMs + expiryFault.advanceClockMs;
        }
      }

      return clockMs;
    },
  });
}
