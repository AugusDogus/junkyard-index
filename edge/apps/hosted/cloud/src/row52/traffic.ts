import { Effect, Schema } from "effect";
import { refuse, type Row52Read } from "./closure.ts";

const n = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const scope = Schema.NonEmptyString;

const window = Schema.Struct({
  from: n,
  until: n,
  closedAt: n,
  unattributed: n,
  scopes: Schema.Array(Schema.Struct({ scope, vercel: n, cloudflare: n })),
});

export const Row52Traffic = Schema.Struct({
  version: Schema.Literal(1),
  host: Schema.Literal("host:api.row52.com"),
  baseline: window,
  ordinary: window,
  routes: Schema.Array(Schema.Struct({ code: Schema.String, physical: scope })),
});

// The day-close runner independently exports both full dispatch windows across
// stacks and aliases of each physical yard, including retries and failures.
export function verifyTraffic(
  day: string,
  traffic: typeof Row52Traffic.Type,
  reads: readonly Pick<Row52Read, "receivedAt" | "localYards">[],
  yards: readonly string[],
) {
  return Effect.gen(function* () {
    const { baseline, ordinary, host } = traffic;

    const start = Date.parse(day + "T00:00:00.000Z"),
      width = 86_400_000;

    if (
      ordinary.from !== start ||
      baseline.until > start ||
      [baseline, ordinary].some(
        (w) =>
          w.from % width !== 0 ||
          w.until !== w.from + width ||
          w.closedAt < w.until ||
          w.unattributed !== 0,
      )
    )
      return yield* refuse(
        "Row52 requires two closed UTC traffic windows with every dispatch attributed.",
      );
    const routes = new Map(traffic.routes.map((r) => [r.code, r.physical]));

    if (
      routes.size !== traffic.routes.length ||
      yards.some((y) => !routes.has(y)) ||
      traffic.routes.some((r) => !/^yard:.+$/u.test(r.physical))
    )
      return yield* refuse("Row52 physical-yard mapping is incomplete or ambiguous.");

    const minimum = new Map<string, number>([
      [host, 0],
      ...[...routes.values()].map((s) => [s, 0] as const),
    ]);

    for (const r of reads) {
      if (r.receivedAt < start || r.receivedAt >= ordinary.until)
        return yield* refuse("The winning Row52 response lies outside the closed dispatch day.");
      const touched = new Set<string>([host]);

      for (const code of r.localYards) {
        const physical = routes.get(code);

        if (!physical)
          return yield* refuse("A grouped Row52 yard has no independent physical scope.");
        touched.add(physical);
      }

      for (const s of touched) minimum.set(s, (minimum.get(s) ?? 0) + 1);
    }

    const historical = new Map(baseline.scopes.map((v) => [v.scope, v]));
    const measured = new Map(ordinary.scopes.map((v) => [v.scope, v]));

    if (
      historical.size !== baseline.scopes.length ||
      measured.size !== ordinary.scopes.length ||
      [...historical.keys(), ...measured.keys()].some((s) => !minimum.has(s))
    )
      return yield* refuse("Row52 traffic contains a duplicate or unexplained physical scope.");

    for (const [s, floor] of minimum) {
      const prior = historical.get(s),
        today = measured.get(s);

      if (
        !prior ||
        !today ||
        prior.cloudflare !== 0 ||
        today.cloudflare !== 0 ||
        today.vercel < floor ||
        today.vercel > prior.vercel
      )
        return yield* refuse(
          "A Row52 scope has missing dispatch evidence, candidate traffic or an increase over its ordinary baseline.",
        );
    }
  });
}
