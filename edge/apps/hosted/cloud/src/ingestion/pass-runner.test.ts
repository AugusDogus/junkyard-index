import { createHmac } from "node:crypto";
import { publishSourceCensus } from "../publication/source.ts";
import { PgliteClient } from "@effect/sql-pglite";
import * as Cloudflare from "alchemy/Cloudflare";
import { reifyBoundConfigProvider } from "alchemy/Runtime";
import { packEnvValue, sanitizeKey, unpackEnvValue } from "alchemy/RuntimeContext";
import { describe, expect, test } from "bun:test";
import {
  Config,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { emitOpsWebhook, OPS_WEBHOOK_SIGNATURE_HEADER } from "../telemetry/ops-webhook.ts";
import type { BetterStackFetch } from "./better-stack-providers.ts";
import { IngestionDay, type IngestionSourceDay, type SourceRunOutcome } from "./contracts.ts";
import {
  createOperatorPassCoordinator,
  HELD_LARGE_SLOT_RETRY_DELAY_MS,
  MAX_HELD_LARGE_SLOT_WAIT_MS,
  MAX_QUEUED_OPERATOR_PASSES,
  OPERATOR_PASS_STATE_KEY,
  summarizePassResult,
  type OperatorPassResultSummary,
  type OperatorPassStorage,
} from "./pass-runner.ts";
import {
  buildIngestionStatusPayload,
  handleOperatorRunRequest,
  planPassExecution,
  reportBetterStackStatus,
  runDuePass,
  workerEnvConfigLayer,
  type OperatorRunDispatch,
} from "../ingestion-worker.ts";
import {
  CHECKPOINT_RESUME_DELAY_MS,
  CHECKPOINT_RESUME_ERROR,
  dueSources,
  formatCheckpointCooldownError,
} from "./schedule.ts";
import { isWorkerHttpSource } from "./worker-http-sources.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

useIngestionTestClock();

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

  test("drained republish pass does not requeue held non-checkpoint or rate-limit-cooldown failures, while still requeuing unstarted, held-large-slot, and checkpoint-resumable sources", async () => {
    let nowMs = T0;
    const mem = createMemoryDoStorage();
    const executedSources: Array<readonly string[] | undefined> = [];

    const coordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.sync(() => nowMs),
        runPass: (pass) =>
          Effect.sync(() => {
            executedSources.push(pass.sources);

            if (executedSources.length === 1) {
              return {
                status: "ok",
                dueCount: 6,
                processedCount: 4,
                heldLargeSources: ["urgiis"],
                drained: true,
                outcomes: [
                  {
                    source: "rightway",
                    runId: "run-rightway-1",
                    status: "held",
                    error:
                      'Container returned HTTP 500: {"error":"Expected HTTP 200, received HTTP 403"}',
                  },
                  {
                    source: "fenix",
                    runId: "run-fenix-1",
                    status: "held",
                    error: 'Container returned HTTP 500: {"error":"unreadable opening page"}',
                  },
                  {
                    source: "whitebradstreet",
                    runId: "run-whitebradstreet-1",
                    status: "held",
                    error: formatCheckpointCooldownError(300_000, "refusal"),
                  },
                  {
                    source: "autorecycler",
                    runId: "run-autorecycler-1",
                    status: "held",
                    error: CHECKPOINT_RESUME_ERROR,
                  },
                  {
                    source: "urgiis",
                    runId: "run-urgiis-held-busy-large-slot",
                    status: "held",
                    error:
                      "Held: all 2 large container slots are busy (pullapart, byot); will run once a large slot frees.",
                  },
                ],
              } satisfies OperatorPassResultSummary;
            }

            if (executedSources.length === 2) {
              return {
                status: "ok",
                dueCount: 3,
                processedCount: 3,
                drained: false,
                outcomes: [
                  {
                    source: "autorecycler",
                    runId: "run-autorecycler-2",
                    status: "published",
                    accepted: 100,
                    observed: 100,
                    yards: 1,
                  },
                  {
                    source: "speedys",
                    runId: "run-speedys-2",
                    status: "published",
                    accepted: 50,
                    observed: 50,
                    yards: 1,
                  },
                  {
                    source: "urgiis",
                    runId: "run-urgiis-2",
                    status: "published",
                    accepted: 200,
                    observed: 200,
                    yards: 2,
                  },
                ],
              } satisfies OperatorPassResultSummary;
            }

            // Pass 3: every requested source fails with a 403 refusal before drain finishes.
            return {
              status: "ok",
              dueCount: 1,
              processedCount: 1,
              drained: true,
              outcomes: [
                {
                  source: "rightway",
                  runId: "run-rightway-3",
                  status: "held",
                  error:
                    'Container returned HTTP 500: {"error":"Expected HTTP 200, received HTTP 403"}',
                },
              ],
            } satisfies OperatorPassResultSummary;
          }),
      }),
    );

    await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["rightway", "fenix", "whitebradstreet", "autorecycler", "speedys", "urgiis"],
        republish: true,
      }),
    );

    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    const afterDrain = await Effect.runPromise(coordinator.getStatus());
    expect(afterDrain.active).toBeNull();
    expect(afterDrain.queued).toHaveLength(1);
    expect(afterDrain.queued[0]?.sources).toEqual(["autorecycler", "speedys", "urgiis"]);
    expect(afterDrain.queued[0]?.republish).toBe(true);
    expect(afterDrain.queued[0]?.notBefore).toBe(T0 + CHECKPOINT_RESUME_DELAY_MS);
    expect(mem.getAlarmAt()).toBe(T0 + CHECKPOINT_RESUME_DELAY_MS);

    // 15s later, only autorecycler (checkpoint resume), speedys (unstarted), and urgiis (busy large slot) run.
    nowMs = T0 + CHECKPOINT_RESUME_DELAY_MS;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    expect(executedSources).toEqual([
      ["rightway", "fenix", "whitebradstreet", "autorecycler", "speedys", "urgiis"],
      ["autorecycler", "speedys", "urgiis"],
    ]);
    expect((await Effect.runPromise(coordinator.getStatus())).queued).toEqual([]);
    expect(mem.getAlarmAt()).toBeNull();

    // When all requested sources failed with non-checkpoint errors before drain, nothing is re-queued.
    nowMs = T0 + 60_000;
    await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["rightway"],
        republish: true,
      }),
    );

    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    const afterAllFailedDrain = await Effect.runPromise(coordinator.getStatus());
    expect(afterAllFailedDrain.queued).toEqual([]);
    expect(mem.getAlarmAt()).toBeNull();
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

  test("explicit POST /run for a 3rd large source holds instead of sharing a busy large slot, surfaces in GET /status and pass summary, then runs once a slot frees", async () => {
    const mem = createMemoryDoStorage();

    const dispatchedSlots: Array<{
      readonly slotName: string;
      readonly sources: readonly string[];
    }> = [];

    let nowMs = T0 + 5 * 60_000;

    const hollanderRow: IngestionSourceDay = {
      source: "hollanderstores",
      day: DAY,
      attempts: 1,
      failedAttempts: 0,
      published: false,
      validationRejected: false,
      lastStartedAt: T0,
      lastCompletedAt: null,
      lastRunId: `cf-hollanderstores-${DAY}-${T0}-pool-large-1`,
      lastError: null,
    };

    const pypRow: IngestionSourceDay = {
      source: "pyp",
      day: DAY,
      attempts: 1,
      failedAttempts: 0,
      published: false,
      validationRejected: false,
      lastStartedAt: T0 + 60_000,
      lastCompletedAt: null,
      lastRunId: `cf-pyp-${DAY}-${T0 + 60_000}-pool-large-2`,
      lastError: null,
    };

    let currentDays: IngestionSourceDay[] = [hollanderRow, pypRow];

    const enabled = ["hollanderstores", "pyp", "row52", "aero"] as const;

    const coordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.succeed(nowMs),
        runPass: (pass) =>
          Effect.sync(() => {
            const due = dueSources({
              days: currentDays,
              enabledSources: pass.sources ?? enabled,
              pausedSources: new Set(),
              nowMs,
              republish: pass.republish,
            });

            const plan = planPassExecution({
              day: pass.day,
              due,
              days: currentDays,
              nowMs,
              explicitRequest: pass.sources !== undefined,
              maxSources: pass.maxSources,
              isHttpSource: isWorkerHttpSource,
            });

            const executedOutcomes = plan.executionLanes.flatMap((lane) => {
              dispatchedSlots.push({ slotName: lane.slotName, sources: lane.sources });

              return lane.sources.map((source) => ({
                source,
                day: pass.day,
                runId: `cf-${source}-${pass.day}-${nowMs}-${lane.slotName}`,
                status: "published" as const,
                accepted: 100,
                observed: 100,
                yards: 1,
              }));
            });

            return summarizePassResult({
              status: "ok",
              dueCount: due.length,
              processedCount: executedOutcomes.length,
              heldLargeSources: plan.heldLargeSources,
              outcomes: [...executedOutcomes, ...plan.heldLargeOutcomes],
            });
          }),
      }),
    );

    const dispatch: OperatorRunDispatch = {
      isConfigured: true,
      enabledSources: enabled,
      enqueue: (request) => coordinator.enqueue(request),
    };

    // 1. Operator requests a 3rd large source (`row52`) while pool-large-1 and pool-large-2 are busy.
    const heldAccepted = await Effect.runPromise(
      handleOperatorRunRequest({ sources: ["row52"] }, DAY, dispatch),
    );

    expect(heldAccepted.status).toBe(202);

    const { passId: originalPassId } = Schema.decodeUnknownSync(
      Schema.Struct({ passId: Schema.NonEmptyString }),
    )(heldAccepted.body);

    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    // Zero container lanes dispatched: neither busy large slot was double-booked.
    expect(dispatchedSlots).toEqual([]);

    const operatorStatusWhileBusy = await Effect.runPromise(coordinator.getStatus());

    const statusWhileBusy = buildIngestionStatusPayload({
      day: DAY,
      enabled,
      paused: new Set(),
      days: currentDays,
      nowMs,
      lastPublishedAt: new Map(),
      resumableSources: new Set(),
      operatorPasses: operatorStatusWhileBusy,
    });

    // GET /status clearly surfaces occupied large slots, held due large sources,
    // and keeps the held operator pass honestly in queued/waiting_large_slot state
    // (NOT falsely marked completed!) with a 30s follow-up DO alarm armed.
    expect(statusWhileBusy.largeSlots).toEqual({
      capacity: 2,
      busy: ["pool-large-1", "pool-large-2"],
      free: [],
      activeSources: ["hollanderstores", "pyp"],
      heldDueSources: ["row52"],
    });

    expect(statusWhileBusy.operatorPasses?.active).toBeNull();
    expect(statusWhileBusy.operatorPasses?.recent).toEqual([]);
    expect(statusWhileBusy.operatorPasses?.queued).toHaveLength(1);
    expect(statusWhileBusy.operatorPasses?.queued[0]).toMatchObject({
      passId: originalPassId,
      status: "waiting_large_slot",
      sources: ["row52"],
      notBefore: nowMs + HELD_LARGE_SLOT_RETRY_DELAY_MS,
      holdStartedAt: nowMs,
      holdUntil: nowMs + MAX_HELD_LARGE_SLOT_WAIT_MS,
      holdAttempts: 1,
    });
    expect(statusWhileBusy.operatorPasses?.queued[0]?.lastHoldError).toContain(
      "large container slots are busy",
    );
    expect(statusWhileBusy.operatorPasses?.queued[0]?.lastHoldError).toContain(
      "hollanderstores, pyp",
    );
    expect(mem.getAlarmAt()).toBe(nowMs + HELD_LARGE_SLOT_RETRY_DELAY_MS);

    // 2. Retry alarm 30s later while slots are STILL busy: stays waiting without spamming recent.
    nowMs += HELD_LARGE_SLOT_RETRY_DELAY_MS;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());
    expect(dispatchedSlots).toEqual([]);

    const stillWaiting = await Effect.runPromise(coordinator.getStatus());
    expect(stillWaiting.recent).toEqual([]);
    expect(stillWaiting.queued).toHaveLength(1);
    expect(stillWaiting.queued[0]?.holdAttempts).toBe(2);
    expect(mem.getAlarmAt()).toBe(nowMs + HELD_LARGE_SLOT_RETRY_DELAY_MS);

    // 3. Once hollanderstores finishes and frees pool-large-1, the follow-up alarm
    //    AUTOMATICALLY runs row52 on pool-large-1 without requiring a second POST /run!
    nowMs = T0 + 9 * 60_000;
    currentDays = [
      {
        ...hollanderRow,
        published: true,
        lastCompletedAt: T0 + 8 * 60_000,
      },
      pypRow,
    ];

    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    expect(dispatchedSlots).toEqual([{ slotName: "pool-large-1", sources: ["row52"] }]);
    expect(mem.getAlarmAt()).toBeNull();

    const operatorStatusAfterFree = await Effect.runPromise(coordinator.getStatus());

    const statusAfterFree = buildIngestionStatusPayload({
      day: DAY,
      enabled,
      paused: new Set(),
      days: currentDays,
      nowMs,
      lastPublishedAt: new Map(),
      resumableSources: new Set(),
      operatorPasses: operatorStatusAfterFree,
    });

    expect(statusAfterFree.largeSlots).toEqual({
      capacity: 2,
      busy: ["pool-large-2"],
      free: ["pool-large-1"],
      activeSources: ["pyp"],
      heldDueSources: [],
    });

    expect(statusAfterFree.operatorPasses?.queued).toEqual([]);
    const completed = statusAfterFree.operatorPasses?.recent[0];
    expect(completed?.passId).toBe(originalPassId);
    expect(completed?.status).toBe("completed");

    if (completed?.status === "completed") {
      expect(completed.result.processedCount).toBe(1);
      expect(completed.result.heldLargeSources).toBeUndefined();
      expect(completed.result.outcomes[0]?.source).toBe("row52");
      expect(completed.result.outcomes[0]?.status).toBe("published");
    }
  });

  test("held explicit POST /run respects drain mode, never starves newly queued small passes, handles mixed batches, and times out cleanly after MAX_HELD_LARGE_SLOT_WAIT_MS", async () => {
    let nowMs = T0;
    const mem = createMemoryDoStorage();
    let slotsBusy = true;

    const executedBatches: Array<{
      readonly passId: string;
      readonly sources?: readonly string[];
    }> = [];

    const coordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.sync(() => nowMs),
        runPass: (pass) =>
          Effect.sync(() => {
            executedBatches.push({
              passId: pass.passId,
              ...(pass.sources !== undefined ? { sources: pass.sources } : undefined),
            });

            const requested = pass.sources ?? [];
            const largeRequested = requested.filter((s) => s === "urgiis" || s === "calton");
            const smallRequested = requested.filter((s) => s !== "urgiis" && s !== "calton");

            const runNow = slotsBusy ? smallRequested : requested;
            const heldLarge = slotsBusy ? largeRequested : [];

            return summarizePassResult({
              status: "ok",
              dueCount: requested.length,
              processedCount: runNow.length,
              heldLargeSources: heldLarge,
              outcomes: [
                ...runNow.map((source) => ({
                  source,
                  day: pass.day,
                  runId: `run-${source}-${nowMs}`,
                  status: "published" as const,
                  accepted: 10,
                  observed: 10,
                  yards: 1,
                })),
                ...heldLarge.map((source) => ({
                  source,
                  day: pass.day,
                  runId: `held-${source}-${nowMs}`,
                  status: "held" as const,
                  error:
                    "Held: all 2 large container slots are busy (pullapart, byot); will run once a large slot frees.",
                })),
              ],
            });
          }),
      }),
    );

    // 1. Mixed batch ["aero", "urgiis"] while large slots are busy:
    //    `aero` completes immediately and records in recent; follow-up pass for ONLY `urgiis`
    //    is automatically queued in `waiting_large_slot` state with a 30s alarm.
    const mixed = await Effect.runPromise(
      coordinator.enqueue({ day: DAY, sources: ["aero", "urgiis"], republish: false }),
    );

    expect(mixed.accepted).toBe(true);

    if (!mixed.accepted) throw new Error("Expected accepted mixed pass");

    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    const afterMixed = await Effect.runPromise(coordinator.getStatus());
    expect(afterMixed.recent).toHaveLength(1);
    expect(afterMixed.recent[0]?.passId).toBe(mixed.pass.passId);
    expect(afterMixed.recent[0]?.status).toBe("completed");
    expect(afterMixed.queued).toHaveLength(1);
    expect(afterMixed.queued[0]).toMatchObject({
      status: "waiting_large_slot",
      sources: ["urgiis"],
      resumedFromPassId: mixed.pass.passId,
      notBefore: T0 + HELD_LARGE_SLOT_RETRY_DELAY_MS,
      holdAttempts: 1,
    });
    expect(mem.getAlarmAt()).toBe(T0 + HELD_LARGE_SLOT_RETRY_DELAY_MS);

    // 2. While `urgiis` is waiting its 30s backoff, operator enqueues small source `speedys`.
    //    `speedys` MUST NOT be starved behind `urgiis`'s 30s wait: alarm pulls forward immediately!
    nowMs = T0 + 5_000;

    const smallPass = await Effect.runPromise(
      coordinator.enqueue({ day: DAY, sources: ["speedys"], republish: false }),
    );

    expect(smallPass.accepted).toBe(true);

    if (!smallPass.accepted) throw new Error("Expected accepted small pass");

    expect(mem.getAlarmAt()).toBe(T0 + 5_000);

    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    expect(executedBatches.at(-1)).toEqual({
      passId: smallPass.pass.passId,
      sources: ["speedys"],
    });
    // Alarm re-arms for `urgiis`'s original 30s retry time.
    expect(mem.getAlarmAt()).toBe(T0 + HELD_LARGE_SLOT_RETRY_DELAY_MS);

    // 3. Deploy sets drain while `urgiis` is waiting; even if large slots free during drain,
    //    the held pass waits until drain clears!
    nowMs = T0 + 10_000;
    const drain = await Effect.runPromise(coordinator.setDrain(5 * 60_000));
    expect(mem.getAlarmAt()).toBe(drain.drainUntil);

    slotsBusy = false;
    nowMs = T0 + HELD_LARGE_SLOT_RETRY_DELAY_MS;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());
    // Must NOT have executed `urgiis` during drain!
    expect(executedBatches.map((b) => b.sources)).toEqual([["aero", "urgiis"], ["speedys"]]);
    expect(mem.getAlarmAt()).toBe(drain.drainUntil);

    // Clear drain -> alarm fires immediately and runs `urgiis` automatically!
    nowMs = T0 + 40_000;
    await Effect.runPromise(coordinator.clearDrain());
    expect(mem.getAlarmAt()).toBe(nowMs);

    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    expect(executedBatches.at(-1)?.sources).toEqual(["urgiis"]);
    const afterUrgiis = await Effect.runPromise(coordinator.getStatus());
    expect(afterUrgiis.queued).toEqual([]);
    expect(afterUrgiis.recent[0]?.status).toBe("completed");
    expect(mem.getAlarmAt()).toBeNull();

    // 4. Bounded max hold window: if slots stay wedged past MAX_HELD_LARGE_SLOT_WAIT_MS,
    //    the held pass terminates cleanly as failed and stops arming alarms.
    slotsBusy = true;
    const wedgeStart = T0 + 60_000;
    nowMs = wedgeStart;

    const wedged = await Effect.runPromise(
      coordinator.enqueue({ day: DAY, sources: ["calton"], republish: false }),
    );

    expect(wedged.accepted).toBe(true);

    if (!wedged.accepted) throw new Error("Expected accepted wedged pass");

    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());
    expect(mem.getAlarmAt()).toBe(wedgeStart + HELD_LARGE_SLOT_RETRY_DELAY_MS);

    // Advance straight to holdUntil (30m later) with slots still busy -> times out cleanly!
    nowMs = wedgeStart + MAX_HELD_LARGE_SLOT_WAIT_MS;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    const afterTimeout = await Effect.runPromise(coordinator.getStatus());
    expect(afterTimeout.active).toBeNull();
    expect(afterTimeout.queued).toEqual([]);
    expect(mem.getAlarmAt()).toBeNull();
    expect(afterTimeout.recent[0]?.passId).toBe(wedged.pass.passId);
    expect(afterTimeout.recent[0]?.status).toBe("failed");

    if (afterTimeout.recent[0]?.status === "failed") {
      expect(afterTimeout.recent[0].error).toContain("Timed out waiting");
      expect(afterTimeout.recent[0].error).toContain("calton");
    }
  });
});

/**
 * Mirrors Alchemy's `Platform.ts` init-phase `ConfigProvider` interceptor that
 * `DurableObject.ts` captures into `services` and `DurableObjectBridge.ts`
 * layers over `WorkerBridge`'s `built.context` for every DO method/alarm.
 */
function createAlchemyDoInterceptingConfigLayer(
  env: Cloudflare.Workers.WorkerEnvironment["Service"],
): Layer.Layer<never> {
  const workerBridgeProvider = ConfigProvider.orElse(
    ConfigProvider.fromUnknown({ ALCHEMY_PHASE: "runtime" }),
    reifyBoundConfigProvider(ConfigProvider.fromUnknown(env), env),
  );

  const doInterceptingProvider = ConfigProvider.make((path) =>
    Effect.gen(function* () {
      const key = sanitizeKey(path.map((segment) => String(segment)).join("_"));
      const node = yield* workerBridgeProvider.load(path);
      const raw = env[key];

      const unpacked = Schema.is(Schema.String)(raw)
        ? unpackEnvValue<string | Redacted.Redacted<string>>(raw)
        : undefined;

      if (unpacked) {
        return ConfigProvider.makeValue(
          Redacted.isRedacted(unpacked) ? Redacted.value(unpacked) : unpacked,
        );
      }

      return node;
    }),
  );

  return ConfigProvider.layer(doInterceptingProvider);
}

describe("scheduled worker vs IngestionPassRunner DO config binding parity", () => {
  test("every config read by the pass runner resolves identically in scheduled context and DO context (including JSON, numeric, and Redacted-marker env vars)", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const nowMs = Date.now();
    const containerAuthHits: string[] = [];

    const containerServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        containerAuthHits.push(req.headers.get("authorization") ?? "");

        return Response.json({ ok: true });
      },
    });

    try {
      const containerUrl = `http://127.0.0.1:${String(containerServer.port)}`;
      const containerSecret = "123456789012";
      const betterStackApiToken = "998877665544";
      const opsWebhookSecret = "554433221100";
      const telemetryRelease = "123456789";

      const providersJson = JSON.stringify({
        row52: {
          resourceId: 9042660,
          heartbeatUrl: "https://uptime.betterstack.com/api/v1/heartbeat/row52-hb-secret",
        },
      });

      const workerEnv: Cloudflare.Workers.WorkerEnvironment["Service"] = {
        INGESTION_CONTAINER_URL: containerUrl,
        INGESTION_CONTAINER_SECRET: containerSecret,
        INGESTION_ENABLED_SOURCES: "row52,pyp,speedys",
        AUTONOMOUS_CONTAINER_SOURCES: "pyp",
        INGESTION_RECORDING_SOURCES: "row52",
        BETTERSTACK_PROVIDERS: providersJson,
        BETTERSTACK_API_TOKEN: betterStackApiToken,
        BETTERSTACK_STATUS_PAGE_ID: "239393",
        JUNKYARD_OPS_WEBHOOK_URL: "https://ops.example.invalid/hooks/ingestion",
        JUNKYARD_OPS_WEBHOOK_SECRET: opsWebhookSecret,
        JUNKYARD_TELEMETRY_RELEASE: telemetryRelease,
        HANDOFF_SNAPSHOTS: { kind: "non-string-r2-binding" },
      };

      const brokenDoConfigLayer = createAlchemyDoInterceptingConfigLayer(workerEnv);

      const betterStackProvidersConfig = Config.option(Config.Redacted("BETTERSTACK_PROVIDERS"));
      const betterStackPageIdConfig = Config.option(Config.String("BETTERSTACK_STATUS_PAGE_ID"));

      const telemetryReleaseConfig = Config.option(
        Config.NonEmptyString("JUNKYARD_TELEMETRY_RELEASE"),
      );

      // 1. Reproduce the production Alchemy DO bug: without `workerEnvConfigLayer`,
      //    both BETTERSTACK_PROVIDERS (JSON object) and BETTERSTACK_STATUS_PAGE_ID
      //    (numeric string) fail with SchemaError(Expected string ...).
      const rawDoProvidersExit = await Effect.runPromiseExit(
        betterStackProvidersConfig.pipe(Effect.provide(brokenDoConfigLayer)),
      );

      expect(Exit.isFailure(rawDoProvidersExit)).toBe(true);

      if (Exit.isFailure(rawDoProvidersExit)) {
        expect(String(rawDoProvidersExit.cause)).toMatch(
          /Expected string\s+at \["BETTERSTACK_PROVIDERS"\]/u,
        );
      }

      const rawDoPageIdExit = await Effect.runPromiseExit(
        betterStackPageIdConfig.pipe(Effect.provide(brokenDoConfigLayer)),
      );

      expect(Exit.isFailure(rawDoPageIdExit)).toBe(true);

      if (Exit.isFailure(rawDoPageIdExit)) {
        expect(String(rawDoPageIdExit.cause)).toMatch(
          /Expected string\s+at \["BETTERSTACK_STATUS_PAGE_ID"\]/u,
        );
      }

      const rawDoReleaseExit = await Effect.runPromiseExit(
        telemetryReleaseConfig.pipe(Effect.provide(brokenDoConfigLayer)),
      );

      expect(Exit.isFailure(rawDoReleaseExit)).toBe(true);

      if (Exit.isFailure(rawDoReleaseExit)) {
        expect(String(rawDoReleaseExit.cause)).toMatch(
          /Expected string\s+at \["JUNKYARD_TELEMETRY_RELEASE"\]/u,
        );
      }

      const scheduledConfigLayer = ConfigProvider.layer(
        ConfigProvider.orElse(
          ConfigProvider.fromUnknown({ ALCHEMY_PHASE: "runtime" }),
          reifyBoundConfigProvider(ConfigProvider.fromUnknown(workerEnv), workerEnv),
        ),
      );

      const { scheduledResult, doResult } = await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* createInventory;
          yield* createCrawlerPublication;
          yield* addPublicationClock;
          yield* createSourceCensus;
          yield* createSourcePause;
          yield* createIngestionSourceDay;
          yield* addIngestionSourceDayFailedAttempts;
          yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${nowMs - 60_000}, '[]'::jsonb, '[]'::jsonb)`;

          const sharedDb = Layer.succeed(SqlClient.SqlClient, sql);

          const executePassInContext = (mode: "scheduled" | "do") =>
            Effect.gen(function* () {
              containerAuthHits.length = 0;

              const betterStackRequests: Array<{
                readonly url: string;
                readonly method: string;
                readonly authorization: string | null;
              }> = [];

              const webhookDeliveries: Array<{
                readonly url: string;
                readonly signature: string | null;
                readonly body: string;
              }> = [];

              const recordedSources: Array<{
                readonly source: string;
                readonly recording: boolean;
              }> = [];

              const bsFetch: BetterStackFetch = async (url, init) => {
                const headers = new Headers(init?.headers);

                betterStackRequests.push({
                  url,
                  method: init?.method ?? "GET",
                  authorization: headers.get("Authorization"),
                });

                if ((init?.method ?? "GET") === "HEAD") return new Response(null, { status: 200 });

                return Response.json({ data: [] });
              };

              const webhookTransport: typeof fetch = Object.assign(
                async (input: RequestInfo | URL, init?: RequestInit) => {
                  const headers = new Headers(init?.headers);

                  webhookDeliveries.push({
                    url: String(input),
                    signature: headers.get(OPS_WEBHOOK_SIGNATURE_HEADER),
                    body: Schema.is(Schema.String)(init?.body) ? init.body : "",
                  });

                  return new Response("ok", { status: 202 });
                },
                { preconnect: fetch.preconnect },
              );

              const passEffect = runDuePass(
                { day: today, republish: false },
                sharedDb,
                () => Effect.succeed({ status: 200, text: "{}" }),
                () => Effect.succeed({ status: 200, text: "{}" }),
                () => Effect.void,
                () => Effect.void,
                () => Effect.void,
                () => Effect.succeed(true),
                () => Effect.succeed({ status: "missing" }),
                () => ({
                  load: () => Effect.succeed({ status: "missing" }),
                  save: () => Effect.succeed(true),
                  clear: () => Effect.void,
                }),
                {
                  load: () => Effect.succeed({ status: "missing" }),
                  save: () => Effect.void,
                },
                {
                  load: () => Effect.succeed({ status: "found", entries: [] }),
                  merge: () => Effect.void,
                  reserve: () => Effect.void,
                },
                {
                  load: () => Effect.succeed([]),
                  merge: () => Effect.void,
                },
                {
                  load: () => Effect.succeed({ status: "found", entries: {} }),
                  merge: () => Effect.void,
                },
                {
                  load: () => Effect.succeed({}),
                  save: () => Effect.void,
                },
                () => Effect.succeed({}),
                (source, state) => reportBetterStackStatus(source, state, bsFetch),
                () => Effect.succeed(false),
                {
                  saveCensus: publishSourceCensus,
                  runSource: (runParams) =>
                    Effect.gen(function* () {
                      recordedSources.push({
                        source: runParams.source,
                        recording: runParams.recordingEnabled === true,
                      });

                      // Exercise INGESTION_CONTAINER_URL + INGESTION_CONTAINER_SECRET via httpChunkRunner.
                      yield* runParams.runner
                        .runChunk({
                          source: runParams.source,
                          day: runParams.day,
                          runId: runParams.runId,
                        })
                        .pipe(Effect.ignore);

                      // Exercise BETTERSTACK_PROVIDERS, BETTERSTACK_API_TOKEN, BETTERSTACK_STATUS_PAGE_ID.
                      if (runParams.onProviderStatus) {
                        yield* runParams.onProviderStatus("published");
                      }

                      return {
                        source: runParams.source,
                        day: runParams.day,
                        runId: runParams.runId,
                        status: "published",
                        accepted: 10,
                        observed: 10,
                        yards: 1,
                      } satisfies SourceRunOutcome;
                    }),
                },
              ).pipe(
                Effect.tap(() =>
                  // Exercise JUNKYARD_OPS_WEBHOOK_URL, JUNKYARD_OPS_WEBHOOK_SECRET, JUNKYARD_TELEMETRY_RELEASE.
                  Effect.gen(function* () {
                    const resolvedRelease = Option.getOrElse(
                      yield* telemetryReleaseConfig,
                      () => "missing",
                    );

                    yield* emitOpsWebhook(
                      {
                        event: "worker.error",
                        key: "ingestion.betterstack:row52:BetterStackReportError",
                        data: {
                          operation: "ingestion.betterstack.row52",
                          kind: "BetterStackReportError",
                          release: resolvedRelease,
                        },
                      },
                      webhookTransport,
                    );
                  }),
                ),
              );

              const result =
                mode === "do"
                  ? yield* passEffect.pipe(Effect.provide(yield* workerEnvConfigLayer))
                  : yield* passEffect;

              return {
                status: result.status,
                sources: recordedSources.sort((a, b) => a.source.localeCompare(b.source)),
                containerAuthHits: [...containerAuthHits],
                betterStackRequests,
                webhookDeliveries,
              };
            }).pipe(
              Effect.provideService(Cloudflare.WorkerEnvironment, workerEnv),
              Effect.provide(mode === "do" ? brokenDoConfigLayer : scheduledConfigLayer),
            );

          const scheduledResult = yield* executePassInContext("scheduled");
          const doResult = yield* executePassInContext("do");

          return { scheduledResult, doResult };
        }).pipe(Effect.provide(PgliteClient.layer())),
      );

      // Exact parity across scheduled worker and IngestionPassRunner DO for every config:
      expect(doResult.status).toBe("ok");
      expect(doResult.sources).toEqual([
        { source: "row52", recording: true },
        { source: "speedys", recording: false },
      ]);
      expect(doResult.sources).toEqual(scheduledResult.sources);
      expect(doResult.containerAuthHits).toEqual([
        `Bearer ${containerSecret}`,
        `Bearer ${containerSecret}`,
      ]);
      expect(doResult.containerAuthHits).toEqual(scheduledResult.containerAuthHits);
      expect(doResult.betterStackRequests).toEqual([
        {
          url: "https://uptime.betterstack.com/api/v1/heartbeat/row52-hb-secret",
          method: "HEAD",
          authorization: null,
        },
        {
          url: "https://uptime.betterstack.com/api/v2/status-pages/239393/status-reports?per_page=50",
          method: "GET",
          authorization: `Bearer ${betterStackApiToken}`,
        },
      ]);
      expect(doResult.betterStackRequests).toEqual(scheduledResult.betterStackRequests);
      expect(doResult.webhookDeliveries).toHaveLength(1);
      expect(doResult.webhookDeliveries[0]?.url).toBe(
        "https://ops.example.invalid/hooks/ingestion",
      );
      expect(doResult.webhookDeliveries[0]?.body).toContain(`"release":"${telemetryRelease}"`);
      expect(doResult.webhookDeliveries[0]?.signature).toBe(
        "sha256=" +
          createHmac("sha256", opsWebhookSecret)
            .update(doResult.webhookDeliveries[0]?.body ?? "")
            .digest("hex"),
      );
      expect(scheduledResult.webhookDeliveries).toHaveLength(1);
      expect(scheduledResult.webhookDeliveries[0]?.url).toBe(doResult.webhookDeliveries[0]?.url);
      expect(scheduledResult.webhookDeliveries[0]?.body).toContain(
        `"release":"${telemetryRelease}"`,
      );

      // Also verify Alchemy auto-bound Redacted marker unwrapping works through workerEnvConfigLayer.
      const markerEnv: Cloudflare.Workers.WorkerEnvironment["Service"] = {
        BETTERSTACK_PROVIDERS: packEnvValue(Redacted.make(providersJson)),
        BETTERSTACK_STATUS_PAGE_ID: packEnvValue(Redacted.make("239393")),
      };

      const markerDecoded = await Effect.runPromise(
        Effect.gen(function* () {
          const restoredLayer = yield* workerEnvConfigLayer;

          return yield* Effect.all([betterStackProvidersConfig, betterStackPageIdConfig]).pipe(
            Effect.provide(restoredLayer),
          );
        }).pipe(
          Effect.provideService(Cloudflare.WorkerEnvironment, markerEnv),
          Effect.provide(createAlchemyDoInterceptingConfigLayer(markerEnv)),
        ),
      );

      expect(Option.isSome(markerDecoded[0])).toBe(true);

      if (Option.isSome(markerDecoded[0])) {
        expect(Redacted.value(markerDecoded[0].value)).toBe(providersJson);
      }

      expect(Option.getOrUndefined(markerDecoded[1])).toBe("239393");
    } finally {
      await containerServer.stop(true);
    }
  });
});
