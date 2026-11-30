import { Effect, Schema } from "effect";
import type { TrafficArchive } from "./load-traffic.ts";
import { CaptureFailed } from "./private-capture.ts";

const bounded = (min: number, max: number) =>
  Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max }));

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const Call = Schema.Struct({
  ordinals: Schema.Array(bounded(0, 63)).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  path: Schema.String.check(
    Schema.isMaxLength(8192),
    Schema.isPattern(/^\/api\/dashboard\/search(?:\?[^#]*)?$/u),
  ),
  expectedCount: Schema.Natural,
  visible: bounded(0, 100),
  orderedVinSha256: digest,
});

const Group = Schema.Struct({
  timestamp: Schema.String,
  signature: Schema.NonEmptyString,
  sentAtMs: Schema.Natural,
  grant: Schema.Literals(["free", "lite", "full"]),
  calls: Schema.Array(Call).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});

export const LoadWindow = Schema.Struct({
  from: Schema.Natural,
  to: Schema.Natural,
  groups: Schema.Array(Group).check(Schema.isMinLength(1)),
});

export type LoadCall = typeof Call.Type & Pick<typeof Group.Type, "grant" | "sentAtMs">;

export const compileLoadWindow = (
  archive: typeof TrafficArchive.Type,
  window: typeof LoadWindow.Type,
) =>
  Effect.gen(function* () {
    const fail = (message: string) => Effect.fail(new CaptureFailed({ message }));
    const start = window.from;
    const end = window.to;

    if (end - start > 48 * 60 * 60 * 1000)
      return yield* fail("The local replay window exceeds the 48-hour duration budget.");

    if (
      end <= start ||
      !archive.some((r) => Date.parse(r.timestamp) < start) ||
      !archive.some((r) => Date.parse(r.timestamp) >= end)
    )
      return yield* fail(
        "The raw archive must bracket both boundaries of the nonempty load window.",
      );

    const sources = new Map<string, number>();

    for (const event of archive) {
      if (!["/1/indexes/*/queries", "/1/indexes/vehicles/query"].includes(event.pathname)) continue;
      const at = Date.parse(event.timestamp);

      if (!Number.isSafeInteger(at)) return yield* fail("Physical search timestamp is invalid.");

      if (at < start || at >= end) continue;
      const key = event.timestamp + "/" + event.signature;

      if (sources.has(key) || !event.observedSubqueryCount || event.status !== "200")
        return yield* fail(
          "The window contains an ambiguous, unsized or unsuccessful physical request. Preserve it as uncovered.",
        );
      sources.set(key, event.observedSubqueryCount);
    }

    const calls: LoadCall[] = [];

    for (const group of window.groups) {
      const key = group.timestamp + "/" + group.signature;
      const size = sources.get(key);
      const drift = group.sentAtMs - Date.parse(group.timestamp);

      if (Math.abs(drift) > 1000)
        return yield* fail(
          "The client dispatch is farther than one second from its matched physical log timestamp.",
        );

      if (!size || group.sentAtMs < start || group.sentAtMs >= end)
        return yield* fail("A dispatch has no unique archive match or is outside the load window.");

      const ordinals = group.calls.flatMap((c) => c.ordinals);

      if (
        ordinals.length !== size ||
        new Set(ordinals).size !== size ||
        ordinals.some((o) => o >= size)
      )
        return yield* fail(
          "At least one subquery in the batch has missing, repeated or invalid receiver coverage.",
        );

      for (const call of group.calls) {
        if (call.visible > call.expectedCount || (group.grant === "free" && call.visible > 24))
          return yield* fail(
            "The expected visible roster conflicts with the observed count or grant.",
          );
        calls.push({ ...call, grant: group.grant, sentAtMs: group.sentAtMs });
      }

      sources.delete(key);
    }

    if (sources.size)
      return yield* fail(
        "The load window omits physical search requests. Capture their effective grants and receiver work before replay.",
      );

    return calls.sort((a, b) => a.sentAtMs - b.sentAtMs);
  });
