import { expect, test } from "bun:test";
import {
  Clock,
  Effect,
  Either,
  Fiber,
  Option,
  TestClock,
  TestContext,
} from "effect";
import {
  ProviderCapacityDeferred,
  ProviderChunkClock,
  ProviderChunkWallTimeout,
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import {
  HostReservation,
  providerHostLease,
  providerHostSlot,
  providerHostTurn,
  withProviderHostLease,
  withProviderHostSlot,
  withProviderHostTurn,
  type ProviderHostPolicy,
  type ProviderHostStore,
  type ProviderLeasePolicy,
} from "./provider-host-slot";
import { runWithQueuedHost } from "./provider-host-test-support";

const policy: ProviderHostPolicy = {
  key: "offline",
  label: "offline",
  leaseMs: 130_000,
  requestMs: 110_000,
  waitMs: 30 * 60_000,
  pollMs: 1000,
  gapMs: 3500,
};

const deadline = ProviderChunkClock.deadline({
  duration: "3 minutes",
  onTimeout: () => new Error("work deadline"),
});

/** A store whose lease frees up once the test clock reaches `freeAt`. */
function busyUntil(freeAt: () => boolean) {
  let reservations = 0;
  const store: ProviderHostStore = {
    reserve: async () => {
      if (!freeAt()) return HostReservation.queued(0, 0);
      reservations++;
      return HostReservation.granted;
    },
    release: async () => true,
    cancel: async () => true,
  };
  return { store, reservations: () => reservations };
}

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestContext.TestContext)));

test("time queued for a shared host turn does not spend the chunk's work deadline", async () => {
  // Queue time does not spend a connector's shorter work deadline as long as
  // total wall time stays within PROVIDER_CHUNK_WALL_LIMIT (180 s).
  const shortDeadline = ProviderChunkClock.deadline({
    duration: "1 minute",
    onTimeout: () => new Error("work deadline"),
  });
  const result = await run(
    Effect.gen(function* () {
      let now = 0;
      const { store, reservations } = busyUntil(() => now >= 90_000);
      const request = withProviderHostSlot(
        policy,
        store,
        Effect.sleep("2 seconds").pipe(Effect.as("page")),
      );
      const fiber = yield* Effect.fork(
        Effect.either(shortDeadline(Effect.all([request, request]))),
      );
      while (fiber.unsafePoll() === null) {
        yield* TestClock.adjust("1 second");
        now += 1000;
      }
      return { exit: yield* Fiber.join(fiber), reservations: reservations() };
    }),
  );
  expect(result.exit).toEqual(Either.right(["page", "page"]));
  expect(result.reservations).toBe(2);
});

test("provider work beyond the deadline still fails the chunk", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.either(deadline(Effect.sleep("4 minutes"))),
      );
      yield* TestClock.adjust("3 minutes");
      return yield* Fiber.join(fiber);
    }),
  );
  expect(Either.isLeft(result) && result.left).toEqual(
    new Error("work deadline"),
  );
});

test("work left excludes queue time, caps at remaining wall time, and is none outside a chunk", async () => {
  const shortDeadline = ProviderChunkClock.deadline({
    duration: "2 minutes",
    onTimeout: () => new Error("work deadline"),
  });
  const result = await run(
    Effect.gen(function* () {
      const outside = yield* ProviderChunkClock.workLeft;
      const fiber = yield* Effect.fork(
        shortDeadline(
          Effect.gen(function* () {
            yield* ProviderChunkClock.queued(Effect.sleep("30 seconds"));
            yield* Effect.sleep("30 seconds");
            return yield* ProviderChunkClock.workLeft;
          }),
        ),
      );
      yield* TestClock.adjust("2 minutes");
      const cappedFiber = yield* Effect.fork(
        deadline(
          Effect.gen(function* () {
            yield* ProviderChunkClock.queued(Effect.sleep("1 minute"));
            yield* Effect.sleep("30 seconds");
            return {
              workLeft: yield* ProviderChunkClock.workLeft,
              fits90: yield* ProviderChunkClock.workFits(90_000),
              fits91: yield* ProviderChunkClock.workFits(91_000),
            };
          }),
        ),
      );
      yield* TestClock.adjust("2 minutes");
      return {
        outside,
        inside: yield* Fiber.join(fiber),
        capped: yield* Fiber.join(cappedFiber),
      };
    }),
  );
  expect(result).toEqual({
    outside: Option.none(),
    // 120 s work limit - 30 s work = 90 s (wall remaining is 120 s)
    inside: Option.some(90_000),
    // 180 s work limit - 30 s work = 150 s, capped at 180 s - 90 s elapsed = 90 s
    capped: {
      workLeft: Option.some(90_000),
      fits90: true,
      fits91: false,
    },
  });
});

test("queue time still counts toward the step's wall limit", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.either(
          deadline(ProviderChunkClock.queued(Effect.sleep("20 minutes"))),
        ),
      );
      yield* TestClock.adjust("3 minutes");
      return yield* Fiber.join(fiber);
    }),
  );
  expect(Either.isLeft(result) && result.left).toBeInstanceOf(
    ProviderChunkWallTimeout,
  );
  expect(Either.isLeft(result) && result.left.message).toContain(
    "180 s queued for shared host turns",
  );
});

test("overlapping waits in one chunk count once", async () => {
  const shortDeadline = ProviderChunkClock.deadline({
    duration: "2 minutes",
    onTimeout: () => new Error("work deadline"),
  });
  const result = await run(
    Effect.gen(function* () {
      const wait = ProviderChunkClock.queued(Effect.sleep("1 minute"));
      const fiber = yield* Effect.fork(
        Effect.either(
          shortDeadline(
            Effect.all([wait, wait], { concurrency: 2 }).pipe(
              Effect.andThen(Effect.sleep("1 minute")),
            ),
          ),
        ),
      );
      yield* TestClock.adjust("2 minutes");
      return yield* Fiber.join(fiber);
    }),
  );
  expect(Either.isRight(result)).toBe(true);
});

const page = (label: string) =>
  providerHostSlot(
    policy,
    Effect.sleep("2 seconds").pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.map((at) => `${label}@${at}`),
    ),
  );

test("a turn waits once and keeps the gap between its requests", async () => {
  const run = await runWithQueuedHost(
    deadline(
      providerHostTurn(
        policy,
        3,
        Effect.all([page("owner"), page("anchor"), page("page")]),
      ),
    ),
    { turnWaitMs: 2 * 60_000 },
  );
  expect(run.result).toEqual(
    Either.right(["owner@122000", "anchor@127500", "page@133000"]),
  );
  expect(run.turns).toHaveLength(1);
  // The lease covers the three requests, each followed by one 3.5 s gap
  // (released at 136.5 s, seen at the next simulated second), and no more.
  expect(run.turns[0]?.releasedAt).toBe(137_000);
}, 60_000);

test("a turn holds the policy gap after requests that took no host slot of their own", async () => {
  // URG IIS takes a turn around its raw fetch. Releasing the lease when the
  // body ends let the next URG source hit the shared backend at once.
  const raw = Effect.sleep("2 seconds").pipe(
    Effect.andThen(Clock.currentTimeMillis),
  );
  for (const turn of [
    providerHostTurn(policy, 1, raw),
    deadline(providerHostTurn(policy, 1, raw)),
    // A raw request after a slotted one in the same turn.
    deadline(
      providerHostTurn(policy, 2, page("slot").pipe(Effect.andThen(raw))),
    ),
  ]) {
    const run = await runWithQueuedHost(turn, { turnWaitMs: 60_000 });
    if (Either.isLeft(run.result)) throw run.result.left;
    const releasedAt = run.turns[0]?.releasedAt ?? 0;
    expect(run.turns).toHaveLength(1);
    expect(releasedAt - run.result.right).toBeGreaterThanOrEqual(policy.gapMs);
    // No second gap is added after the policy gap.
    expect(releasedAt - run.result.right).toBeLessThan(policy.gapMs + 1000);
  }
}, 60_000);

test("a turn that cannot arrive before the chunk's horizon is deferred and gives up its place", async () => {
  const run = await runWithQueuedHost(deadline(page("late")), {
    turnWaitMs: 7 * 60_000,
  });
  expect(Either.isLeft(run.result) && run.result.left).toBeInstanceOf(Error);
  const deferred = await runWithQueuedHost(
    deadline(providerHostTurn(policy, 1, page("late"))),
    { turnWaitMs: 7 * 60_000 },
  );
  expect(Either.isLeft(deferred.result) && deferred.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(deferred.turns).toHaveLength(0);
  expect(deferred.cancelled).toBe(1);
  // Waiting stops early enough for the estimated request to still fit.
  expect(deferred.elapsedMs).toBeLessThan(3 * 60_000 - 20_000);
}, 60_000);

test("work still running at the chunk's horizon is interrupted, deferred and releases its lease", async () => {
  const run = await runWithQueuedHost(
    deadline(
      providerHostTurn(
        policy,
        2,
        Effect.all([page("first"), Effect.sleep("10 minutes")]),
      ),
    ),
    { turnWaitMs: 2 * 60_000 },
  );
  expect(Either.isLeft(run.result) && run.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(run.turns).toHaveLength(1);
  expect(run.turns[0]?.releasedAt).not.toBeNull();
  expect(run.turns[0]?.releasedAt ?? Infinity).toBeLessThanOrEqual(3 * 60_000);
}, 60_000);

test("a deferred turn ends an advanced chunk early and defers one that has not advanced", async () => {
  const deferred = new ProviderTurnDeferred({
    host: "offline",
    stage: "wait",
    elapsedMs: 0,
    queuedMs: 0,
  });
  const advanced = await run(
    ProviderChunkClock.unlessDeferred(true)(Effect.fail(deferred)),
  );
  const fresh = await run(
    Effect.either(
      ProviderChunkClock.unlessDeferred(false)(Effect.fail(deferred)),
    ),
  );
  const other = await run(
    Effect.either(
      ProviderChunkClock.unlessDeferred(true)(
        Effect.fail(new Error("HTTP 500")),
      ),
    ),
  );
  expect(advanced).toEqual(Option.none());
  expect(fresh).toEqual(Either.left(deferred));
  expect(other).toEqual(Either.left(new Error("HTTP 500")));
});

const refused = (retryAfterMs: number | null) =>
  new ProviderRefusedDeferred({
    failure: new ProviderFailure({
      context: "Example page",
      fault: { kind: "rate-limited", status: 429, retryAfterMs },
    }),
    cooldown: { delayMs: 5 * 60_000, doubling: true, limitMs: 60 * 60_000 },
  });

test.each([
  [
    "capacity",
    new ProviderCapacityDeferred({ provider: "P", detail: "busy." }),
  ],
  [
    "not ready",
    new ProviderNotReadyDeferred({ provider: "P", detail: "late." }),
  ],
  ["refused", refused(null)],
])(
  "a %s deferral also ends an advanced chunk early and defers one that has not advanced",
  async (_kind, deferral) => {
    expect(
      await Effect.runPromise(
        ProviderChunkClock.unlessDeferred(true)(Effect.fail(deferral)),
      ),
    ).toEqual(Option.none());
    const before = await Effect.runPromise(
      Effect.either(
        ProviderChunkClock.unlessDeferred(false)(Effect.fail(deferral)),
      ),
    );
    expect(Either.isLeft(before) && before.left).toBe(deferral);
  },
);

test("a refusal's cooldown carries its Retry-After; other deferrals use the source default", () => {
  expect(ProviderChunkClock.cooldownOf(refused(null))).toEqual({
    delayMs: 5 * 60_000,
    doubling: true,
    limitMs: 60 * 60_000,
    retryAfterMs: 0,
  });
  expect(ProviderChunkClock.cooldownOf(refused(20 * 60_000))).toEqual({
    delayMs: 5 * 60_000,
    doubling: true,
    limitMs: 60 * 60_000,
    retryAfterMs: 20 * 60_000,
  });
  expect(
    ProviderChunkClock.deferredChunkMessage(refused(20 * 60_000)),
  ).toContain("retries this chunk after at least 20 minutes");
  // A connector that wraps the deferral fails the chunk for a step retry
  // instead, so the deferral's own message promises no cooldown.
  expect(refused(20 * 60_000).message).not.toContain("retries this chunk");
  expect(
    ProviderChunkClock.cooldownOf(
      new ProviderNotReadyDeferred({ provider: "P", detail: "late." }),
    ),
  ).toBeNull();
});

test("a wrapped provider failure keeps every deferral as it is and wraps only other failures", async () => {
  const wrap = ProviderChunkClock.wrapFailure(
    (cause) => new Error("Example provider failed", { cause }),
  );
  const deferrals = [
    new ProviderTurnDeferred({
      host: "offline",
      stage: "work",
      elapsedMs: 0,
      queuedMs: 0,
    }),
    new ProviderCapacityDeferred({ provider: "P", detail: "busy." }),
    new ProviderNotReadyDeferred({ provider: "P", detail: "late." }),
    refused(null),
  ];
  for (const deferral of deferrals) {
    const result = await Effect.runPromise(
      Effect.either(wrap(Effect.fail(deferral))),
    );
    expect(Either.isLeft(result) && result.left).toBe(deferral);
    const failed = await Effect.runPromise(wrap(Effect.fail(deferral))).catch(
      (error: unknown) => error,
    );
    expect(ProviderChunkClock.deferralOf(failed)).toBe(deferral);
  }
  const other = new Error("HTTP 500");
  const wrapped = await Effect.runPromise(
    Effect.either(wrap(Effect.fail(other))),
  );
  expect(Either.isLeft(wrapped) && wrapped.left).toEqual(
    new Error("Example provider failed", { cause: other }),
  );
  expect(Either.isLeft(wrapped) && wrapped.left.cause).toBe(other);
});

test("only a deferral that failed the chunk itself defers it", async () => {
  const deferred = new ProviderTurnDeferred({
    host: "offline",
    stage: "wait",
    elapsedMs: 0,
    queuedMs: 0,
  });
  const failure = (effect: Effect.Effect<never, unknown>) =>
    Effect.runPromise(effect).catch((error: unknown) => error);
  expect(
    ProviderChunkClock.deferralOf(await failure(Effect.fail(deferred))),
  ).toBe(deferred);
  expect(
    ProviderChunkClock.deferralOf(
      await failure(Effect.fail(new Error("provider", { cause: deferred }))),
    ),
  ).toBeNull();
  expect(ProviderChunkClock.deferralOf(new Error("HTTP 500"))).toBeNull();
  const capacity = new ProviderCapacityDeferred({
    provider: "Hyperbrowser",
    detail: "Maximum number of active sessions (1) reached.",
  });
  expect(
    ProviderChunkClock.deferralOf(await failure(Effect.fail(capacity))),
  ).toBe(capacity);
  // The chunk deadline races the chunk against its watch; the deferral is
  // still the run's only failure.
  expect(
    ProviderChunkClock.deferralOf(
      await failure(deadline(Effect.fail(deferred))),
    ),
  ).toBe(deferred);
});

test("a reservation still in flight when the turn's wait budget ends is never left holding the lease", async () => {
  // Near the horizon a turn may wait only milliseconds. A reservation
  // can outlast that and still grant the lease, which must then be released.
  let granted = false,
    released = false;
  const store: ProviderHostStore = {
    reserve: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      granted = true;
      return HostReservation.granted;
    },
    release: async () => {
      released = true;
      return true;
    },
    cancel: async () => true,
  };
  await run(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.either(
          deadline(
            ProviderChunkClock.queued(Effect.sleep(151_450)).pipe(
              Effect.andThen(
                withProviderHostTurn(policy, store, 1, Effect.void),
              ),
            ),
          ),
        ),
      );
      yield* TestClock.adjust(151_450);
      while (fiber.unsafePoll() === null) {
        yield* Effect.promise(
          () => new Promise<void>((resolve) => setTimeout(resolve, 5)),
        );
        yield* TestClock.adjust("1 second");
      }
    }),
  );
  expect(granted).toBe(true);
  expect(released).toBe(true);
}, 60_000);

/** What `work` alone settles to. */
const settled = (work: Effect.Effect<void, Error>) =>
  Effect.runSync(Effect.either(work));

const leasePolicy: ProviderLeasePolicy = {
  key: "browser",
  label: "browser session",
  leaseMs: 11 * 60_000,
  waitMs: 5 * 60_000,
  pollMs: 1000,
};

test("a scoped lease waits its turn without spending work time and is held until its scope closes, on success or failure", async () => {
  for (const work of [Effect.void, Effect.fail(new Error("refused"))]) {
    const run = await runWithQueuedHost(
      deadline(
        Effect.scoped(
          providerHostLease(leasePolicy).pipe(
            Effect.andThen(Effect.sleep("80 seconds")),
            Effect.andThen(work),
          ),
        ),
      ),
      { turnWaitMs: 60_000 },
    );
    // 60 s queued plus 80 s of work fits inside PROVIDER_CHUNK_WALL_LIMIT (180 s).
    expect(run.result).toEqual(settled(work));
    expect(run.turns).toHaveLength(1);
    expect(run.turns[0]?.acquiredAt).toBe(60_000);
    expect(run.turns[0]?.leaseMs).toBe(leasePolicy.leaseMs);
    const releasedAt = run.turns[0]?.releasedAt ?? 0;
    expect(releasedAt).toBeGreaterThanOrEqual(140_000);
    expect(releasedAt).toBeLessThan(143_000);
  }
}, 60_000);

test("a busy lease defers once the chunk's remaining work would no longer fit, and gives up its place", async () => {
  const run = await runWithQueuedHost(
    deadline(Effect.scoped(providerHostLease(leasePolicy))),
    { turnWaitMs: 7 * 60_000 },
  );
  expect(Either.isLeft(run.result) && run.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(run.turns).toHaveLength(0);
  expect(run.cancelled).toBe(1);
  // The horizon is 160 s; 90 s of browser work reserve must still fit after it.
  expect(run.elapsedMs).toBeGreaterThan(60_000);
  expect(run.elapsedMs).toBeLessThanOrEqual(72_000);
}, 60_000);

test("a duration above PROVIDER_CHUNK_WALL_LIMIT is still capped at PROVIDER_CHUNK_WALL_LIMIT", async () => {
  const overBudget = ProviderChunkClock.deadline({
    duration: "10 minutes",
    onTimeout: () => new Error("work deadline"),
  });
  const result = await run(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.either(overBudget(Effect.sleep("10 minutes"))),
      );
      yield* TestClock.adjust("3 minutes");
      return yield* Fiber.join(fiber);
    }),
  );
  expect(Either.isLeft(result) && result.left).toEqual(
    new Error("work deadline"),
  );
});

test("a lease is never awaited inside a shared host turn, so a turn holder cannot wait on a lease holder", async () => {
  const reserved: string[] = [];
  const store: ProviderHostStore = {
    reserve: async (token) => {
      reserved.push(token);
      return HostReservation.granted;
    },
    release: async () => true,
    cancel: async () => true,
  };
  const result = await Effect.runPromise(
    Effect.either(
      withProviderHostTurn(
        { ...policy, gapMs: 0 },
        store,
        1,
        Effect.scoped(withProviderHostLease(leasePolicy, store)),
      ),
    ),
  );
  expect(Either.isLeft(result) && result.left.message).toContain(
    "inside a shared host turn",
  );
  // Only the turn reserved.
  expect(reserved).toHaveLength(1);
});

test("work-allowance deferrals and transient ProviderNotReadyDeferred are classified separately from server refusals", () => {
  const allowance = new ProviderTurnDeferred({
    host: "leblancsauto.hollanderstores.com",
    stage: "allowance",
    elapsedMs: 41_200,
    queuedMs: 0,
  });
  const queueWait = new ProviderTurnDeferred({
    host: "urg",
    stage: "wait",
    elapsedMs: 120_000,
    queuedMs: 118_000,
  });
  const transientNotReady = new ProviderNotReadyDeferred({
    provider: "Weber Brothers",
    detail: "https://weberbrothersauto.com/page/7/?perpage=36 did not finish within 25 seconds.",
    kind: "transient",
    diagnostic: { status: "timeout", retryAfter: null, elapsedMs: 25_000 },
  });
  const refusalNotReady = new ProviderNotReadyDeferred({
    provider: "Calton",
    detail: "HTTP 403 mid-crawl refusal",
    diagnostic: { status: 403, retryAfter: "600", elapsedMs: 320 },
  });
  const untaggedNotReady = new ProviderNotReadyDeferred({
    provider: "Littleton",
    detail: "SiteGround bot challenge.",
  });

  expect(ProviderChunkClock.isWorkAllowanceDeferral(allowance)).toBe(true);
  expect(ProviderChunkClock.isWorkAllowanceDeferral(queueWait)).toBe(false);
  expect(ProviderChunkClock.isWorkAllowanceDeferral(transientNotReady)).toBe(
    false,
  );
  expect(ProviderChunkClock.isServerRefusalDeferral(allowance)).toBe(false);
  expect(ProviderChunkClock.isServerRefusalDeferral(queueWait)).toBe(false);
  expect(ProviderChunkClock.isServerRefusalDeferral(transientNotReady)).toBe(
    false,
  );
  expect(ProviderChunkClock.isServerRefusalDeferral(refusalNotReady)).toBe(
    true,
  );
  expect(ProviderChunkClock.isServerRefusalDeferral(untaggedNotReady)).toBe(
    true,
  );
  expect(ProviderChunkClock.diagnosticOf(allowance)).toEqual({
    status: "timeout",
    retryAfter: null,
    elapsedMs: 41_200,
  });
});
