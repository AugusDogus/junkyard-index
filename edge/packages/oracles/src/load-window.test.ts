import { expect, test } from "bun:test";
import { Clock, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { compileLoadWindow } from "./load-window.ts";
import { scheduleLoad } from "./load-scheduler.ts";

const base = {
  timestamp: "1970-01-01T00:00:01Z",
  signature: "batch",
  pathname: "/1/indexes/*/queries",
  status: "200",
  disposition: "incomplete-request",
  observedSubqueryCount: 2,
};

const archive = [
  { ...base, timestamp: "1970-01-01T00:00:00Z" },
  base,
  { ...base, timestamp: "1970-01-01T00:00:02Z" },
];

const call = {
  ordinals: [0, 1],
  path: "/api/dashboard/search",
  expectedCount: 8,
  visible: 8,
  orderedVinSha256: "4".repeat(64),
};

const group = {
  timestamp: base.timestamp,
  signature: "batch",
  sentAtMs: 1019,
  grant: "free" as const,
  calls: [call],
};

const window = { from: 1000, to: 1100, groups: [group] };

test("requires complete physical request and ordinal coverage within an independently bracketed window", async () => {
  const compile = (groups: typeof window.groups, sources = archive) =>
    Effect.runPromise(compileLoadWindow(sources, { ...window, groups }));

  expect(await compile([group])).toEqual([{ ...call, sentAtMs: 1019, grant: "free" }]);
  await expect(
    Effect.runPromise(compileLoadWindow(archive, { ...window, to: 49 * 3_600_000 })),
  ).rejects.toThrow("48-hour duration budget");
  await expect(compile([group], archive.slice(1))).rejects.toThrow("bracket");
  await expect(compile([group], [...archive, base])).rejects.toThrow("ambiguous");
  await expect(compile([], archive)).rejects.toThrow("omits");
  await expect(compile([{ ...group, calls: [{ ...call, ordinals: [1, 1] }] }])).rejects.toThrow(
    "coverage",
  );
});

test("stops a simultaneous burst at the in-flight limit without queueing more requests", async () => {
  const checked = await Effect.runPromise(compileLoadWindow(archive, window));
  const calls = Array.from({ length: 4 }, () => checked).flat();
  let sent = 0;

  const receive = () =>
    Effect.gen(function* () {
      sent++;
      yield* Effect.sleep(1000);

      return "done";
    });

  const run = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(scheduleLoad(calls, 1000, 1100, 10, 2, receive));
    yield* TestClock.adjust(2000);

    return yield* Fiber.join(fiber);
  });

  await expect(Effect.runPromise(run.pipe(Effect.provide(TestClock.layer())))).rejects.toThrow(
    "in-flight",
  );
  expect(sent).toBe(2);
});

test("time compression preserves each original dispatch and records receiver completion", async () => {
  const calls = await Effect.runPromise(compileLoadWindow(archive, window));

  const run = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        scheduleLoad(calls, 1000, 1100, 1, 2, () => Effect.succeed("ok")),
      );

      yield* TestClock.adjust(1100);

      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(run.results.map((r) => r.due - run.start)).toEqual([19]);
  expect(run.results.map((r) => r.receipt)).toEqual(["ok"]);
  expect(run.end - run.start).toBeGreaterThanOrEqual(98);
});

test("wakes before a long quiet interval ends when long native timers overshoot", async () => {
  const calls = await Effect.runPromise(compileLoadWindow(archive, window));

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;

      const timer = {
        ...clock,
        sleep(duration: Duration.Duration) {
          const ms = Duration.toMillis(duration);

          return clock.sleep(Duration.millis(ms > 1000 ? ms + 34 : ms));
        },
      };

      const fiber = yield* Effect.forkChild(
        scheduleLoad(calls, -56_000, 1100, 1, 2, () => Effect.succeed("ok")).pipe(
          Effect.provideService(Clock.Clock, timer),
        ),
      );

      yield* TestClock.adjust(59_000);

      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(result.results.map((r) => r.offsetMs)).toEqual([0]);
});
