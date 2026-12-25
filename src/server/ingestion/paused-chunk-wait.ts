import { AsyncLocalStorage } from "node:async_hooks";
import { Effect, FiberRef } from "effect";
import { z } from "zod";
import type {
  DeferralWait,
  ProviderDeferralDiagnostic,
  ProviderDeferralKind,
} from "./provider-chunk-clock";

/**
 * A provider refusal that ended an advanced chunk early
 * (`ProviderChunkClock.unlessDeferred`): the chunk returned its validated
 * checkpoint as paused, and the source waits this out before its next chunk,
 * as it would after a deferred chunk, so the next chunk does not resend the
 * refused request at once. Data only, so the workflow sandbox reads it from
 * the chunk result.
 */
export type PausedChunkWait = {
  readonly message: string;
  readonly cooldown: DeferralWait;
  readonly diagnostic?: ProviderDeferralDiagnostic;
  readonly kind?: ProviderDeferralKind;
};

type Recorder = { wait: PausedChunkWait | null };

const CurrentRecorder = FiberRef.unsafeMake<Recorder | null>(null);
// Effect's scheduler can run a fiber's work outside the async context that
// started it, so the recorder enters Effect only where a program starts
// (`bind`), and is a FiberRef from there on.
const chunkRecorder = new AsyncLocalStorage<Recorder>();

const PausedChunkWaitSchema = z.object({
  message: z.string(),
  cooldown: z.object({
    delayMs: z.number().nonnegative(),
    doubling: z.boolean(),
    limitMs: z.number().nonnegative(),
    retryAfterMs: z.number().nonnegative(),
  }),
  diagnostic: z
    .object({
      status: z.union([z.number().int(), z.literal("timeout")]),
      retryAfter: z.string().nullable(),
      elapsedMs: z.number().nonnegative(),
    })
    .optional(),
  kind: z.enum(["refusal", "transient"]).optional(),
}) satisfies z.ZodType<PausedChunkWait>;

const longestMs = (wait: PausedChunkWait) =>
  Math.max(wait.cooldown.delayMs, wait.cooldown.retryAfterMs);

export const PausedChunkWait = {
  /** The wait a checkpoint row stored (`ingestion_source_run.paused_wait`),
   * or null when it stored none. */
  parse: (
    stored: string | null,
    sourceRunId: string,
  ): PausedChunkWait | null => {
    if (stored === null) return null;
    const parsed = PausedChunkWaitSchema.safeParse(JSON.parse(stored));
    if (!parsed.success)
      throw new Error(
        `Source run ${sourceRunId} stored an invalid paused_wait (${parsed.error.message}). Its checkpoint and inventory are intact; clear paused_wait on that ingestion_source_run row to resume without waiting.`,
      );
    return parsed.data;
  },

  /** Runs one chunk fetch and returns its result with the longest wait a
   * refusal recorded while it ran, or null. */
  around: async <A>(
    fetch: () => Promise<A>,
  ): Promise<{ result: A; wait: PausedChunkWait | null }> => {
    const recorder: Recorder = { wait: null };
    const result = await chunkRecorder.run(recorder, fetch);
    return { result, wait: recorder.wait };
  },

  /** Records into the calling chunk (`around`) the refusals `effect` returns
   * a checkpoint for. Call it where the chunk's Effect program is run. */
  bind: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    const recorder = chunkRecorder.getStore();
    return recorder
      ? Effect.locally(effect, CurrentRecorder, recorder)
      : effect;
  },

  /** Records `wait` for the current chunk, keeping the longest one. Outside
   * a recorded chunk this does nothing. */
  record: (wait: PausedChunkWait): Effect.Effect<void> =>
    Effect.flatMap(FiberRef.get(CurrentRecorder), (recorder) =>
      Effect.sync(() => {
        if (
          recorder &&
          (recorder.wait === null || longestMs(wait) > longestMs(recorder.wait))
        )
          recorder.wait = wait;
      }),
    ),
} as const;
