import { RuntimeContext } from "alchemy";
import { Cause, Effect } from "effect";
import type { HandoffBucket } from "./handoff-store.ts";

/**
 * Sends an alert unless `key` was already claimed, and says whether it arrived. One that did not
 * arrive gives its claim back, so the next one can try.
 */
export const alertOnce = Effect.fnUntraced(function* (
  bucket: HandoffBucket,
  key: string,
  record: string,
  send: Effect.Effect<boolean>,
) {
  const written = yield* bucket
    .put(key, record, {
      httpMetadata: { contentType: "application/json" },
      onlyIf: { etagDoesNotMatch: "*" },
    })
    .pipe(Effect.provide(RuntimeContext.phantom));

  if (written === null) return false;

  const releaseClaim = bucket.delete
    ? bucket.delete(key).pipe(Effect.provide(RuntimeContext.phantom), Effect.ignore)
    : Effect.void;

  const delivered = yield* send.pipe(
    Effect.onInterrupt(() => releaseClaim),
    Effect.catchCause((c) =>
      Cause.hasInterruptsOnly(c) ? Effect.interrupt : Effect.succeed(false),
    ),
  );

  if (!delivered) yield* releaseClaim;

  return delivered;
});
