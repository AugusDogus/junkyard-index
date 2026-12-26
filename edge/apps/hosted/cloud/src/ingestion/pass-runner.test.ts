import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { IngestionDay } from "./contracts.ts";
import {
  createOperatorPassCoordinator,
  MAX_QUEUED_OPERATOR_PASSES,
  OPERATOR_PASS_STATE_KEY,
  type OperatorPassResultSummary,
  type OperatorPassStorage,
} from "./pass-runner.ts";
import { handleOperatorRunRequest, type OperatorRunDispatch } from "../ingestion-worker.ts";

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
const T0 = Date.parse(`${DAY}T22:00:00.000Z`);

function createMemoryDoStorage() {
  const kv = new Map<string, unknown>();
  let alarmAt: number | null = null;
  let alarmSets = 0;

  const storage: OperatorPassStorage = {
    get: (key: string) =>
      Effect.sync(() => {
        const value = kv.get(key);

        return value === undefined ? undefined : structuredClone(value);
      }),
    put: (key: string, value) =>
      Effect.sync(() => {
        kv.set(key, structuredClone(value));
      }),
    getAlarm: () => Effect.sync(() => alarmAt),
    setAlarm: (scheduledTime: number) =>
      Effect.sync(() => {
        alarmAt = scheduledTime;
        alarmSets += 1;
      }),
  };

  return {
    storage,
    getAlarmAt: () => alarmAt,
    getAlarmSets: () => alarmSets,
    clearAlarmForFire: () => {
      alarmAt = null;
    },
  };
}

describe("IngestionPassRunner operator pass coordinator (DO alarm detached execution)", () => {
  test("enqueue returns immediately with queued passId and arms DO alarm while pass executes detached", async () => {
    let nowMs = T0;
    const mem = createMemoryDoStorage();
    const passStarted = Effect.runSync(Deferred.make<string>());
    const releasePass = Effect.runSync(Deferred.make<void>());
    const executedIds: string[] = [];

    const coordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.sync(() => nowMs),
        runPass: (pass) =>
          Effect.gen(function* () {
            executedIds.push(pass.passId);
            yield* Deferred.succeed(passStarted, pass.passId);
            yield* Deferred.await(releasePass);

            return {
              status: "ok",
              dueCount: 1,
              processedCount: 1,
              outcomes: [
                {
                  source: "autorecycler",
                  runId: "cf-autorecycler-2026-12-26-1",
                  status: "published",
                  accepted: 25_000,
                  observed: 25_000,
                  yards: 14,
                },
              ],
            } satisfies OperatorPassResultSummary;
          }),
      }),
    );

    // 1. Enqueue returns immediately WITHOUT running the pass synchronously.
    const enqueued = await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["autorecycler"],
        republish: true,
      }),
    );

    expect(enqueued.accepted).toBe(true);

    if (!enqueued.accepted) throw new Error("Expected accepted pass");

    expect(enqueued.pass.status).toBe("queued");
    expect(enqueued.pass.day).toBe(DAY);
    expect(enqueued.pass.sources).toEqual(["autorecycler"]);
    expect(enqueued.pass.republish).toBe(true);
    expect(enqueued.queuePosition).toBe(0);
    expect(executedIds).toEqual([]);
    expect(mem.getAlarmAt()).toBe(T0);

    // Status before alarm fires shows queued pass.
    const beforeAlarm = await Effect.runPromise(coordinator.getStatus());
    expect(beforeAlarm.active).toBeNull();
    expect(beforeAlarm.queued).toHaveLength(1);
    expect(beforeAlarm.queued[0]?.passId).toBe(enqueued.pass.passId);

    // 2. Detached DO alarm fires.
    nowMs = T0 + 100;
    mem.clearAlarmForFire();
    const alarmFiber = Effect.runFork(coordinator.alarm());
    const activeId = await Effect.runPromise(Deferred.await(passStarted));
    expect(activeId).toBe(enqueued.pass.passId);

    // Status while running shows active pass (and is never blocked by the running pass).
    const whileRunning = await Effect.runPromise(coordinator.getStatus());
    expect(whileRunning.active?.passId).toBe(enqueued.pass.passId);
    expect(whileRunning.active?.status).toBe("running");
    expect(whileRunning.active?.startedAt).toBe(T0 + 100);
    expect(whileRunning.queued).toEqual([]);

    // 3. Second operator request arrives mid-pass -> queued without losing it when pass 1 finishes.
    nowMs = T0 + 30_000;

    const second = await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["speedys"],
        maxSources: 1,
        republish: false,
      }),
    );

    expect(second.accepted).toBe(true);

    if (!second.accepted) throw new Error("Expected accepted second pass");

    expect(second.queuePosition).toBe(0);

    const midStatus = await Effect.runPromise(coordinator.getStatus());
    expect(midStatus.active?.passId).toBe(enqueued.pass.passId);
    expect(midStatus.queued.map((q) => q.passId)).toEqual([second.pass.passId]);

    // 4. Complete pass 1 -> moves to recent AND re-arms alarm for pass 2.
    nowMs = T0 + 120_000;
    await Effect.runPromise(Deferred.succeed(releasePass, undefined));
    await Effect.runPromise(Fiber.join(alarmFiber));

    const afterPass1 = await Effect.runPromise(coordinator.getStatus());
    expect(afterPass1.active).toBeNull();
    expect(afterPass1.queued.map((q) => q.passId)).toEqual([second.pass.passId]);
    expect(afterPass1.recent[0]).toMatchObject({
      passId: enqueued.pass.passId,
      status: "completed",
      finishedAt: T0 + 120_000,
    });
    expect(mem.getAlarmAt()).toBe(T0 + 120_000);

    // 5. Second alarm runs pass 2 cleanly.
    nowMs = T0 + 120_500;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    const afterPass2 = await Effect.runPromise(coordinator.getStatus());
    expect(afterPass2.active).toBeNull();
    expect(afterPass2.queued).toEqual([]);
    expect(afterPass2.recent.map((r) => r.passId)).toEqual([
      second.pass.passId,
      enqueued.pass.passId,
    ]);
    expect(mem.getAlarmAt()).toBeNull();
  });

  test("fresh DO isolate recovers from an evicted running pass by marking it interrupted and draining queued passes", async () => {
    let nowMs = T0;
    const mem = createMemoryDoStorage();
    const ran: string[] = [];

    // Seed storage as if a previous isolate was evicted mid-pass while a second pass was queued.
    await Effect.runPromise(
      mem.storage.put(OPERATOR_PASS_STATE_KEY, {
        active: {
          passId: "op-crashed-1",
          status: "running",
          day: DAY,
          sources: ["autorecycler"],
          republish: true,
          enqueuedAt: T0 - 60_000,
          startedAt: T0 - 59_000,
        },
        queued: [
          {
            passId: "op-queued-2",
            status: "queued",
            day: DAY,
            sources: ["speedys"],
            republish: false,
            enqueuedAt: T0 - 10_000,
          },
        ],
        recent: [],
      }),
    );

    const freshCoordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.sync(() => nowMs),
        runPass: (pass) =>
          Effect.sync(() => {
            ran.push(pass.passId);

            return { status: "ok", dueCount: 1, processedCount: 1, outcomes: [] };
          }),
      }),
    );

    await Effect.runPromise(freshCoordinator.alarm());

    expect(ran).toEqual(["op-queued-2"]);
    const status = await Effect.runPromise(freshCoordinator.getStatus());
    expect(status.active).toBeNull();
    expect(status.queued).toEqual([]);
    expect(status.recent.map((r) => ({ id: r.passId, status: r.status }))).toEqual([
      { id: "op-queued-2", status: "completed" },
      { id: "op-crashed-1", status: "interrupted" },
    ]);
  });

  test("rejects enqueue when queue reaches MAX_QUEUED_OPERATOR_PASSES", async () => {
    const mem = createMemoryDoStorage();

    const coordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.succeed(T0),
        runPass: () =>
          Effect.succeed({ status: "ok", dueCount: 0, processedCount: 0, outcomes: [] }),
      }),
    );

    for (let i = 0; i < MAX_QUEUED_OPERATOR_PASSES; i += 1) {
      const res = await Effect.runPromise(
        coordinator.enqueue({ day: DAY, sources: ["speedys"], republish: false }),
      );

      expect(res.accepted).toBe(true);
    }

    const overflow = await Effect.runPromise(
      coordinator.enqueue({ day: DAY, sources: ["speedys"], republish: false }),
    );

    expect(overflow).toEqual({
      accepted: false,
      reason: "queue_full",
      maxQueued: MAX_QUEUED_OPERATOR_PASSES,
    });
  });

  test("a failed writeState() during alarm() does not leave isExecutingLocally stuck true and lock out subsequent alarms", async () => {
    const mem = createMemoryDoStorage();
    let failNextPut = false;
    const ran: string[] = [];

    const flakyStorage = {
      ...mem.storage,
      put: (key: string, value: Parameters<typeof mem.storage.put>[1]) =>
        Effect.suspend(() => {
          if (failNextPut) {
            failNextPut = false;

            return Effect.die(new Error("Simulated transient DO storage put failure"));
          }

          return mem.storage.put(key, value);
        }),
    };

    const coordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: flakyStorage,
        now: () => Effect.succeed(T0),
        runPass: (pass) =>
          Effect.sync(() => {
            ran.push(pass.passId);

            return { status: "ok" as const, dueCount: 1, processedCount: 1, outcomes: [] };
          }),
      }),
    );

    const queued = await Effect.runPromise(
      coordinator.enqueue({ day: DAY, sources: ["speedys"], republish: false }),
    );

    expect(queued.accepted).toBe(true);

    // First alarm fails while persisting the running state before runPass starts.
    failNextPut = true;
    await expect(Effect.runPromise(coordinator.alarm())).rejects.toThrow(
      "Simulated transient DO storage put failure",
    );
    expect(ran).toEqual([]);

    // Subsequent alarm retry MUST recover and run the queued pass (never locked out!).
    await Effect.runPromise(coordinator.alarm());
    expect(ran).toHaveLength(1);

    const status = await Effect.runPromise(coordinator.getStatus());
    expect(status.active).toBeNull();
    expect(status.queued).toEqual([]);
    expect(status.recent).toHaveLength(1);
    expect(status.recent[0]?.status).toBe("completed");
  });
});

describe("POST /run async HTTP dispatch validation", () => {
  test("validates payload, enrollment, config, and returns HTTP 202 with passId when queued", async () => {
    const enqueuedRequests: unknown[] = [];

    const dispatch: OperatorRunDispatch = {
      isConfigured: true,
      enabledSources: ["autorecycler", "speedys"],
      enqueue: (request) =>
        Effect.sync(() => {
          enqueuedRequests.push(request);

          return {
            accepted: true as const,
            queuePosition: 0,
            pass: {
              passId: "op-2026-12-26-test-1",
              status: "queued" as const,
              day: request.day,
              ...(request.sources !== undefined ? { sources: request.sources } : undefined),
              ...(request.maxSources !== undefined
                ? { maxSources: request.maxSources }
                : undefined),
              republish: request.republish,
              enqueuedAt: T0,
            },
          };
        }),
    };

    // Valid republish request -> HTTP 202 Accepted immediately.
    const accepted = await Effect.runPromise(
      handleOperatorRunRequest({ sources: ["autorecycler"], republish: true }, DAY, dispatch),
    );

    expect(accepted.status).toBe(202);
    expect(accepted.body).toEqual({
      passId: "op-2026-12-26-test-1",
      status: "queued",
      day: DAY,
      sources: ["autorecycler"],
      republish: true,
      enqueuedAt: T0,
      queuePosition: 0,
    });
    expect(enqueuedRequests).toHaveLength(1);

    // Unenrolled source -> HTTP 403 without enqueueing.
    const notEnrolled = await Effect.runPromise(
      handleOperatorRunRequest({ sources: ["aero"], republish: false }, DAY, dispatch),
    );

    expect(notEnrolled.status).toBe(403);
    expect(notEnrolled.body).toEqual({ day: DAY, status: "not_enrolled", outcomes: [] });
    expect(enqueuedRequests).toHaveLength(1);

    // Republish without sources -> HTTP 400 without enqueueing.
    const badRepublish = await Effect.runPromise(
      handleOperatorRunRequest({ republish: true }, DAY, dispatch),
    );

    expect(badRepublish.status).toBe(400);
    expect(enqueuedRequests).toHaveLength(1);

    // Unconfigured secret -> HTTP 200 unconfigured without enqueueing.
    const unconfigured = await Effect.runPromise(
      handleOperatorRunRequest({ sources: ["autorecycler"], republish: true }, DAY, {
        ...dispatch,
        isConfigured: false,
      }),
    );

    expect(unconfigured.status).toBe(200);
    expect(unconfigured.body).toEqual({ day: DAY, status: "unconfigured", outcomes: [] });
  });
});
