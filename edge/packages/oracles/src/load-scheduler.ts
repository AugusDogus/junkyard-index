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
    const wall = yield* Clock.currentTimeMillis;
    const epoch = yield* Clock.monotonicTimeNanos;
    const now = Effect.map(Clock.monotonicTimeNanos, (n) => wall + Number(n - epoch) / 1_000_000);
    const start = wall + 1000;
    const active = yield* Ref.make(0);
    const peak = yield* Ref.make(0);

    const dispatch = (call: LoadCall, due: number) =>
      Effect.gen(function* () {
        const at = yield* now;

        if (at - due > 10 || at < due)
          return yield* new CaptureFailed({
            message: `Load dispatch was due at offset ${due - start} ms and reached the sender at ${(at - start).toFixed(3)} ms. Stop this level.`,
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

    const groups = new Map<number, LoadCall[]>();

    for (const call of calls) {
      const offset = Math.round((call.sentAtMs - from) / scale);
      const group = groups.get(offset);

      if (group) group.push(call);
      else groups.set(offset, [call]);
    }

    const completed = yield* Effect.forEach(
      groups,
      ([offset, group]) =>
        Effect.gen(function* () {
          const due = start + offset;
          let remaining = due - (yield* now);

          // One timer per burst. Long native timers can wake tens of milliseconds
          // late after an idle interval, so recheck before the final short waits.
          if (remaining > 1000) yield* Effect.sleep(Math.floor(remaining - 1000));

          while ((remaining = due - (yield* now)) > 0)
            yield* Effect.sleep(Math.max(1, Math.min(32, Math.floor(remaining / 2))));

          return yield* Effect.forEach(group, (call) => dispatch(call, due), {
            concurrency: "unbounded",
          });
        }),
      { concurrency: "unbounded" },
    );

    const results = completed.flat();
    const until = start + (to - from) / scale - (yield* now);

    if (until > 0) yield* Effect.sleep(until);

    return { start, end: yield* now, peak: yield* Ref.get(peak), results };
  });
}
