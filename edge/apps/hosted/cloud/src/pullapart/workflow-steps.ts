import * as Cloudflare from "alchemy/Cloudflare";
import { Clock, Effect } from "effect";
import { workflowError } from "./workflow-run.ts";
import { PullapartBudgetDeferred } from "./budget.ts";

export type PullapartStep = Effect.Success<typeof Cloudflare.Workflows.WorkflowStep>;

// Return only serializable checkpoint summaries from native steps. Raw observations stay in R2.
export function checkpoint<A, E>(step: PullapartStep, name: string, effect: Effect.Effect<A, E>) {
  return step.do({ name, effect, retries: { limit: 0, delay: "1 second", backoff: "constant" } });
}

// Two active yards share each host with Vercel. Spread simultaneous wake-ups over the measured
// inter-request spacing instead of polling every yard at the same instant.
function retryStagger(name: string, round: number, pacingMs: number) {
  const suffix = name.slice(-8);
  const seed = Number.parseInt(suffix, 16);

  return Math.floor((((seed + round * 2654435761) >>> 0) / 0x1_0000_0000) * pacingMs);
}

export function pacedStep<A, E>(
  step: {
    run: <T, F>(name: string, work: Effect.Effect<T, F>) => Effect.Effect<T, F>;
    sleepUntil: PullapartStep["sleepUntil"];
  },
  day: string,
  name: string,
  work: Effect.Effect<A, E>,
) {
  const midnight = Date.parse(day + "T00:00:00Z") + 86_400_000;

  return Effect.gen(function* () {
    for (let round = 0; ; round++) {
      const label = name + "-" + round;

      const outcome = yield* step.run(
        label,
        work.pipe(
          Effect.map((value) => ({ kind: "done", value }) as const),
          Effect.catchIf(
            (error): error is E & PullapartBudgetDeferred =>
              error instanceof PullapartBudgetDeferred,
            (error) =>
              Clock.currentTimeMillis.pipe(
                Effect.map(
                  (now) =>
                    ({
                      kind: "wait",
                      retryAt:
                        Math.max(
                          now + Math.min(300_000, 1000 * 2 ** Math.min(round, 9)),
                          error.retryAt,
                        ) + retryStagger(name, round, error.pacingMs),
                    }) as const,
                ),
              ),
          ),
        ),
      );

      if (outcome.kind === "done") return outcome.value;

      if (!Number.isSafeInteger(outcome.retryAt) || outcome.retryAt >= midnight)
        return yield* workflowError(
          "Pull-A-Part has no remaining same-day grant window for " + name,
        );
      yield* step.sleepUntil(label + "-pace", outcome.retryAt);
    }
  });
}
