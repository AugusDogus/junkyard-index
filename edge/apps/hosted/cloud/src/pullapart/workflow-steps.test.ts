import { expect, test } from "bun:test";
import { Clock, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { PullapartBudgetDeferred } from "./budget.ts";
import { pacedStep } from "./workflow-steps.ts";

test("a stuck shared host permit backs off, respects cooldown, and stops at UTC midnight", async () => {
  const day = "2026-12-01";
  const start = Date.parse(day + "T07:00:00Z");
  const directive = start + 2500;
  const wakes: number[] = [];
  let probes = 0;

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      yield* clock.setTime(start);

      const run = pacedStep(
        {
          run: (_name, work) => {
            probes++;

            return work;
          },
          sleepUntil: (_name, time) =>
            Effect.gen(function* () {
              const ms = Number(time);
              wakes.push(ms);
              yield* clock.setTime(ms);
            }),
        },
        day,
        "request-7fffffff",
        Effect.gen(function* () {
          return yield* new PullapartBudgetDeferred({
            retryAt: Math.max(directive, (yield* clock.currentTimeMillis) + 250),
            pacingMs: 250,
          });
        }),
      );

      return yield* Effect.exit(run.pipe(Effect.provideService(Clock.Clock, clock)));
    }).pipe(Effect.scoped),
  );

  expect(Exit.isFailure(result)).toBe(true);
  expect(wakes[0]).toBeGreaterThanOrEqual(directive);
  expect(wakes[0]).toBeLessThan(directive + 250);
  expect(probes).toBeLessThan(220);
  expect(wakes.at(-1)).toBeLessThan(Date.parse("2026-12-02T00:00:00Z"));
});
