import { Clock, Effect, Ref } from "effect";
import type { LoadCall } from "./load-window.ts";
import { CaptureFailed } from "./private-capture.ts";

export type Scale = 1 | 10 | 50;

export function scheduleLoad<A>(
  calls: readonly LoadCall[],
  from: number,
  to: number,
  scale: Scale,
  limit: number,
  receive: (call: LoadCall) => Effect.Effect<A, CaptureFailed>,
) {
  return Effect.gen(function* () {
    // Give the driver one second to install the input controls and schedule
    // the first group before the initial simultaneous requests arrive.
    const start = (yield* Clock.currentTimeMillis) + 1000;
    const active = yield* Ref.make(0);
    const peak = yield* Ref.make(0);

    const dispatch = (call: LoadCall) =>
      Effect.gen(function* () {
        const due = start + Math.round((call.sentAtMs - from) / scale);
        const remaining = due - (yield* Clock.currentTimeMillis);

        if (remaining > 0) yield* Effect.sleep(remaining);
        const at = yield* Clock.currentTimeMillis;

        if (at - due > 10 || at < due)
          return yield* new CaptureFailed({
            message:
              "The load driver missed a scheduled dispatch by more than 10 ms or its clock moved backward. Stop before distorting the trace.",
          });
        const previous = yield* Ref.modify(active, (n) => [n, n < limit ? n + 1 : n]);

        // Never queue overdue dispatches behind the receiver or silently drop a burst.
        if (previous >= limit)
          return yield* Effect.fail(
            new CaptureFailed({
              message:
                "Load saturated the in-flight cap. Stop this level and retain the failed run.",
            }),
          );
        yield* Ref.update(peak, (n) => Math.max(n, previous + 1));

        const receipt = yield* receive(call).pipe(
          Effect.ensuring(Ref.update(active, (n) => n - 1)),
        );

        return { due, at, offsetMs: at - due, receipt };
      });

    const results = yield* Effect.forEach(calls, dispatch, { concurrency: "unbounded" });
    const until = start + (to - from) / scale - (yield* Clock.currentTimeMillis);

    if (until > 0) yield* Effect.sleep(until);

    return { start, end: yield* Clock.currentTimeMillis, peak: yield* Ref.get(peak), results };
  });
}
