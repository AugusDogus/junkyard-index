import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { PausedChunkWait } from "./paused-chunk-wait";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";

const cooldown = { delayMs: 5 * 60_000, doubling: true, limitMs: 60 * 60_000 };
const refused = (retryAfterMs: number | null) =>
  new ProviderRefusedDeferred({
    failure: new ProviderFailure({
      context: "Example page",
      fault: { kind: "rate-limited", status: 429, retryAfterMs },
    }),
    cooldown,
  });
/** One chunk, run the way the durable source runs it. */
const chunk = <A, E>(effect: Effect.Effect<A, E>) =>
  PausedChunkWait.around(() => Effect.runPromise(PausedChunkWait.bind(effect)));

test("a refusal that ends an advanced chunk early records the wait it asks for", async () => {
  const { result, wait } = await chunk(
    ProviderChunkClock.unlessDeferred(true)(Effect.fail(refused(120_000))),
  );
  expect(result).toEqual(Option.none());
  expect(wait?.cooldown).toEqual({ ...cooldown, retryAfterMs: 120_000 });
  expect(wait?.message).toContain("Example page");
});

test("a chunk keeps the longest wait among its refusals, including in forked fibers", async () => {
  const { wait } = await chunk(
    Effect.all(
      [refused(null), refused(30 * 60_000), refused(60_000)].map((deferral) =>
        ProviderChunkClock.unlessDeferred(true)(Effect.fail(deferral)),
      ),
      { concurrency: "unbounded" },
    ),
  );
  expect(wait?.cooldown.retryAfterMs).toBe(30 * 60_000);
});

test("a turn deferral, a deferral before any advance and a finished chunk record no wait", async () => {
  const turn = await chunk(
    ProviderChunkClock.unlessDeferred(true)(
      Effect.fail(
        new ProviderTurnDeferred({
          host: "example",
          stage: "wait",
          elapsedMs: 0,
          queuedMs: 0,
        }),
      ),
    ),
  );
  expect(turn.wait).toBeNull();
  const fresh = await chunk(
    Effect.either(
      ProviderChunkClock.unlessDeferred(false)(Effect.fail(refused(60_000))),
    ),
  );
  expect(fresh.wait).toBeNull();
  const done = await chunk(
    ProviderChunkClock.unlessDeferred(true)(Effect.succeed(1)),
  );
  expect(done.wait).toBeNull();
});

test("concurrent chunks record only their own refusals", async () => {
  const [quiet, loud] = await Promise.all([
    chunk(Effect.sleep(20).pipe(Effect.as(1))),
    chunk(
      Effect.sleep(10).pipe(
        Effect.zipRight(
          ProviderChunkClock.unlessDeferred(true)(Effect.fail(refused(60_000))),
        ),
      ),
    ),
  ]);
  expect(quiet.wait).toBeNull();
  expect(loud.wait?.cooldown.retryAfterMs).toBe(60_000);
});

test("a refusal outside a recorded chunk is still returned as a checkpoint", async () => {
  expect(
    await Effect.runPromise(
      ProviderChunkClock.unlessDeferred(true)(Effect.fail(refused(null))),
    ),
  ).toEqual(Option.none());
});
