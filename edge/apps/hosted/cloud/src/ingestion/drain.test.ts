import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertInbox } from "../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createLiveModelCount } from "../migrations/live-model-count.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { allowSameDayOperatorRepublish } from "../migrations/same-day-operator-republish.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { seedSourceCensusBaseline } from "../publication/source.ts";
import {
  handleDrainRequest,
  runCronTickWithDrain,
  type DrainEndpointDispatch,
} from "../ingestion-worker.ts";
import { runSourceDailyIngestion, type ProgressCheckpointStore } from "./census-driver.ts";
import {
  IngestionDay,
  type ChunkRequest,
  type ChunkResponse,
  type IngestionSourceDay,
} from "./contracts.ts";
import { listSourceDays, publishedRunForDay } from "./day-store.ts";
import type {
  ProgressCheckpoint,
  ProgressCheckpointReadResult,
  StreamedPartReadResult,
} from "./handoff-store.ts";
import {
  createOperatorPassCoordinator,
  DEFAULT_DRAIN_TTL_MS,
  MAX_DRAIN_TTL_MS,
  type OperatorPassResultSummary,
  type OperatorPassStorage,
} from "./pass-runner.ts";
import {
  activeInFlightSources,
  CHECKPOINT_RESUME_DELAY_MS,
  CHECKPOINT_RESUME_ERROR,
  dueSources,
  STALE_IN_FLIGHT_TAKEOVER_MS,
} from "./schedule.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

useIngestionTestClock();

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
const T0 = Date.parse(`${DAY}T22:00:00.000Z`);
const DAY_MS = 86_400_000;

function createMemoryDoStorage() {
  const kv = new Map<string, unknown>();
  let alarmAt: number | null = null;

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
      }),
  };

  return {
    storage,
    getAlarmAt: () => alarmAt,
    clearAlarmForFire: () => {
      alarmAt = null;
    },
  };
}

const makeYard = (code = "main"): CensusYard => ({
  source: "speedys",
  code,
  name: `Speedys ${code}`,
  operator: null,
  address: null,
  city: "Dayton",
  state: "OH",
  postalCode: null,
  lat: 39.75,
  lng: -84.19,
  websiteUrl: null,
  phone: null,
  email: null,
});

const makeVehicle = (vin: string, availableDate = "2026-08-11"): CensusVehicle => ({
  source: "speedys",
  year: 2018,
  make: "Honda",
  model: "Civic",
  vin,
  locationCode: "main",
  locationName: "Speedys main",
  locationCity: "Dayton",
  state: "Ohio",
  stateAbbr: "OH",
  lat: 39.75,
  lng: -84.19,
  color: "Silver",
  stockNumber: null,
  imageUrl: null,
  detailsUrl: null,
  partsUrl: null,
  pricesUrl: null,
  section: null,
  row: null,
  space: null,
  engine: null,
  trim: null,
  transmission: null,
  availableDate,
});

const setupDb = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createSearch;
  yield* addPackedSearchCards;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* createAcceptedCensusBaseline;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createSearchVisibility;
  yield* createAuth;
  yield* createAlertPreferences;
  yield* createDefaultCountReceipt;
  yield* createAlertHandoff;
  yield* createAlertInbox;
  yield* createSourceCensus;
  yield* createNativeYardDirectory;
  yield* createSourcePause;
  yield* createVehicleObservation;
  yield* createIngestionSourceDay;
  yield* addIngestionSourceDayFailedAttempts;
  yield* createYardPoints;
  yield* verifyFromYardPoints;
  yield* createLiveModelCount;
  yield* allowSameDayOperatorRepublish;
});

function createMemoryCheckpointStore(): ProgressCheckpointStore & {
  readonly checkpoints: Map<string, ProgressCheckpoint>;
  readonly parts: Map<string, readonly CensusVehicle[]>;
} {
  const checkpoints = new Map<string, ProgressCheckpoint>();
  const parts = new Map<string, readonly CensusVehicle[]>();

  return {
    checkpoints,
    parts,
    load: (day, source) =>
      Effect.sync((): ProgressCheckpointReadResult => {
        const found = checkpoints.get(`${day}:${source}`);

        return found ? { status: "found", checkpoint: found } : { status: "missing" };
      }),
    save: (checkpoint) =>
      Effect.sync(() => {
        checkpoints.set(`${checkpoint.day}:${checkpoint.source}`, checkpoint);

        return true;
      }),
    clear: (day, source, options) =>
      Effect.sync(() => {
        const prior = checkpoints.get(`${day}:${source}`);
        checkpoints.delete(`${day}:${source}`);

        if (!options?.keepParts && prior?.version === 2) {
          for (const ref of prior.streamedParts) parts.delete(ref.key);
        }

        if (options?.extraPartKeys) {
          for (const key of options.extraPartKeys) parts.delete(key);
        }
      }),
    writePart: (key, vehicles) =>
      Effect.sync(() => {
        parts.set(key, [...vehicles]);
      }),
    readPart: (key) =>
      Effect.sync((): StreamedPartReadResult => {
        const found = parts.get(key);

        return found ? { status: "found", vehicles: [...found] } : { status: "missing" };
      }),
    deleteParts: (keys) =>
      Effect.sync(() => {
        for (const key of keys) parts.delete(key);
      }),
  };
}

describe("Drain state lifecycle: set, clear, 15m cap and auto-expiry", () => {
  test("setDrain defaults to 15m, caps at 15m, auto-expires at drainUntil, and survives DO isolate restart", async () => {
    let nowMs = T0;
    const mem = createMemoryDoStorage();

    const makeCoord = () =>
      Effect.runSync(
        createOperatorPassCoordinator({
          storage: mem.storage,
          now: () => Effect.sync(() => nowMs),
          runPass: () =>
            Effect.succeed({ status: "ok", dueCount: 0, processedCount: 0, outcomes: [] }),
        }),
      );

    const coord = makeCoord();

    expect(await Effect.runPromise(coord.getDrainState())).toEqual({
      active: false,
      drainUntil: null,
    });

    // Default TTL is 15 minutes.
    const setDefault = await Effect.runPromise(coord.setDrain());
    expect(DEFAULT_DRAIN_TTL_MS).toBe(15 * 60 * 1000);
    expect(MAX_DRAIN_TTL_MS).toBe(15 * 60 * 1000);
    expect(setDefault.draining).toBe(true);
    expect(setDefault.drainUntil).toBe(T0 + 15 * 60 * 1000);

    // Requesting a TTL above 15m is capped at 15m.
    const setCapped = await Effect.runPromise(coord.setDrain(60 * 60 * 1000));
    expect(setCapped.drainUntil).toBe(T0 + MAX_DRAIN_TTL_MS);

    // Durable across a fresh DO isolate restart (simulating Worker deploy).
    const freshCoord = makeCoord();
    nowMs = T0 + 14 * 60 * 1000 + 59_999;
    expect(await Effect.runPromise(freshCoord.getDrainState())).toEqual({
      active: true,
      drainUntil: T0 + MAX_DRAIN_TTL_MS,
    });

    // Auto-expires cleanly at drainUntil (never leaves crawls permanently paused).
    nowMs = T0 + MAX_DRAIN_TTL_MS;
    expect(await Effect.runPromise(freshCoord.getDrainState())).toEqual({
      active: false,
      drainUntil: null,
    });

    // Setting a shorter TTL and explicitly clearing clears immediately.
    await Effect.runPromise(freshCoord.setDrain(5 * 60 * 1000));
    expect((await Effect.runPromise(freshCoord.getDrainState())).active).toBe(true);

    const cleared = await Effect.runPromise(freshCoord.clearDrain());
    expect(cleared.draining).toBe(false);
    expect(cleared.drainUntil).toBeNull();
    expect(await Effect.runPromise(freshCoord.getDrainState())).toEqual({
      active: false,
      drainUntil: null,
    });
  });

  test("POST /drain, POST /drain { active: false }, and DELETE /drain return expected payloads", async () => {
    let nowMs = T0;
    const mem = createMemoryDoStorage();

    const coord = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.sync(() => nowMs),
        runPass: () =>
          Effect.succeed({ status: "ok", dueCount: 0, processedCount: 0, outcomes: [] }),
      }),
    );

    const dispatch: DrainEndpointDispatch = {
      setDrain: (ttlMs) => coord.setDrain(ttlMs),
      clearDrain: () => coord.clearDrain(),
      getActiveSources: () => Effect.succeed(["urgiis"]),
    };

    const enabled = await Effect.runPromise(handleDrainRequest("POST", {}, dispatch));
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual({
      draining: true,
      drainUntil: T0 + DEFAULT_DRAIN_TTL_MS,
      activePasses: [],
      activeOperatorPass: null,
      activeSources: ["urgiis"],
    });

    const clearedViaPost = await Effect.runPromise(
      handleDrainRequest("POST", { active: false }, dispatch),
    );

    expect(clearedViaPost.status).toBe(200);
    expect(clearedViaPost.body).toEqual({
      draining: false,
      drainUntil: null,
      resumedPasses: [],
      activePasses: [],
      activeOperatorPass: null,
      activeSources: ["urgiis"],
    });

    await Effect.runPromise(handleDrainRequest("POST", { ttlMs: 120_000 }, dispatch));
    nowMs += 1_000;

    const clearedViaDelete = await Effect.runPromise(handleDrainRequest("DELETE", {}, dispatch));
    expect(clearedViaDelete.status).toBe(200);
    expect(clearedViaDelete.body).toEqual({
      draining: false,
      drainUntil: null,
      resumedPasses: [],
      activePasses: [],
      activeOperatorPass: null,
      activeSources: ["urgiis"],
    });
  });

  test("activeInFlightSources includes live runs and ignores completed, explicit holdOpen, and stale (>20m) rows", () => {
    const days: IngestionSourceDay[] = [
      {
        source: "urgiis",
        day: DAY,
        attempts: 1,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastStartedAt: T0 - 60_000,
        lastCompletedAt: null,
        lastRunId: "live-1",
        lastError: null,
      },
      {
        source: "autorecycler",
        day: DAY,
        attempts: 2,
        failedAttempts: 0,
        published: true,
        validationRejected: false,
        lastStartedAt: T0 - 30_000,
        lastCompletedAt: null,
        lastRunId: "live-repub-1",
        lastError: null,
      },
      {
        source: "speedys",
        day: DAY,
        attempts: 1,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastStartedAt: T0 - 120_000,
        lastCompletedAt: T0 - 10_000,
        lastRunId: "done-1",
        lastError: CHECKPOINT_RESUME_ERROR,
      },
      {
        source: "aero",
        day: DAY,
        attempts: 1,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastStartedAt: T0 - 60_000,
        lastCompletedAt: null,
        lastRunId: "hold-open-1",
        lastError: "Supplier requested a cooldown of 60000 ms.",
      },
      {
        source: "calton",
        day: DAY,
        attempts: 1,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastStartedAt: T0 - STALE_IN_FLIGHT_TAKEOVER_MS,
        lastCompletedAt: null,
        lastRunId: "stale-dead-1",
        lastError: null,
      },
    ];

    expect(activeInFlightSources(days, T0)).toEqual(["urgiis", "autorecycler"]);
  });
});

describe("Cron and DO alarm refuse to start new passes while drain is active", () => {
  test("cron tick starts zero passes while drain is active and runs normally once cleared", async () => {
    let executed = 0;

    const skipped = await Effect.runPromise(
      runCronTickWithDrain({
        day: DAY,
        getDrainState: () => Effect.succeed({ active: true, drainUntil: T0 + 60_000 }),
        executePass: () =>
          Effect.sync(() => {
            executed += 1;

            return {
              day: DAY,
              status: "ok" as const,
              dueCount: 1,
              processedCount: 1,
              outcomes: [],
            };
          }),
      }),
    );

    expect(skipped).toEqual({
      day: DAY,
      status: "draining",
      drainUntil: T0 + 60_000,
      dueCount: 0,
      processedCount: 0,
      outcomes: [],
    });
    expect(executed).toBe(0);

    const ran = await Effect.runPromise(
      runCronTickWithDrain({
        day: DAY,
        getDrainState: () => Effect.succeed({ active: false, drainUntil: null }),
        executePass: () =>
          Effect.sync(() => {
            executed += 1;

            return {
              day: DAY,
              status: "ok" as const,
              dueCount: 1,
              processedCount: 1,
              outcomes: [],
            };
          }),
      }),
    );

    expect(ran.status).toBe("ok");
    expect(executed).toBe(1);
  });

  test("DO alarm does not start queued passes during drain, re-arms for drainUntil without dropping them, and resumes on clear or expiry", async () => {
    let nowMs = T0;
    const mem = createMemoryDoStorage();
    const ranPasses: string[] = [];

    const coordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.sync(() => nowMs),
        runPass: (pass) =>
          Effect.sync(() => {
            ranPasses.push(pass.passId);

            return { status: "ok", dueCount: 1, processedCount: 1, outcomes: [] };
          }),
      }),
    );

    // Enable drain for 15m, then enqueue an operator pass.
    await Effect.runPromise(coordinator.setDrain(DEFAULT_DRAIN_TTL_MS));

    const enqueued = await Effect.runPromise(
      coordinator.enqueue({ day: DAY, sources: ["autorecycler"], republish: true }),
    );

    expect(enqueued.accepted).toBe(true);
    // Alarm armed for drainUntil, not immediately.
    expect(mem.getAlarmAt()).toBe(T0 + DEFAULT_DRAIN_TTL_MS);

    // Even if an alarm fires early while draining, pass is NOT started and NOT dropped.
    nowMs = T0 + 60_000;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    expect(ranPasses).toEqual([]);
    const duringDrain = await Effect.runPromise(coordinator.getStatus());
    expect(duringDrain.active).toBeNull();
    expect(duringDrain.queued).toHaveLength(1);
    expect(mem.getAlarmAt()).toBe(T0 + DEFAULT_DRAIN_TTL_MS);

    // When drain auto-expires at drainUntil, alarm runs the queued pass cleanly.
    nowMs = T0 + DEFAULT_DRAIN_TTL_MS;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    expect(ranPasses).toHaveLength(1);
    const afterExpiry = await Effect.runPromise(coordinator.getStatus());
    expect(afterExpiry.active).toBeNull();
    expect(afterExpiry.queued).toEqual([]);
    expect(afterExpiry.drainUntil).toBeNull();
  });
});

describe("Auto-requeue drained operator passes with >=15s checkpoint resume delay", () => {
  test("drained operator pass requeues remaining unpublished sources with notBefore >= 15s and resumes after DELETE /drain", async () => {
    let nowMs = T0;
    const mem = createMemoryDoStorage();
    const pass1Started = Effect.runSync(Deferred.make<void>());
    const releasePass1 = Effect.runSync(Deferred.make<void>());

    const calls: Array<{
      readonly passId: string;
      readonly sources?: readonly string[];
      readonly republish: boolean;
      readonly startedAt: number;
    }> = [];

    const coordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.sync(() => nowMs),
        runPass: (pass) =>
          Effect.gen(function* () {
            calls.push({
              passId: pass.passId,
              ...(pass.sources !== undefined ? { sources: pass.sources } : undefined),
              republish: pass.republish,
              startedAt: nowMs,
            });

            if (calls.length === 1) {
              yield* Deferred.succeed(pass1Started, undefined);
              yield* Deferred.await(releasePass1);

              // Simulate speedys finished publishing while autorecycler saved checkpoint due to drain.
              return {
                status: "ok",
                dueCount: 2,
                processedCount: 2,
                drained: true,
                outcomes: [
                  {
                    source: "speedys",
                    runId: "run-speedys-1",
                    status: "published",
                    accepted: 100,
                    observed: 100,
                    yards: 1,
                  },
                  {
                    source: "autorecycler",
                    runId: "run-autorecycler-1",
                    status: "held",
                    error: CHECKPOINT_RESUME_ERROR,
                  },
                ],
              } satisfies OperatorPassResultSummary;
            }

            return {
              status: "ok",
              dueCount: 1,
              processedCount: 1,
              drained: false,
              outcomes: [
                {
                  source: "autorecycler",
                  runId: "run-autorecycler-2",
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

    const enqueued = await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["speedys", "autorecycler"],
        republish: true,
      }),
    );

    expect(enqueued.accepted).toBe(true);

    // Pass 1 starts executing.
    nowMs = T0 + 100;
    mem.clearAlarmForFire();
    const pass1Fiber = Effect.runFork(coordinator.alarm());
    await Effect.runPromise(Deferred.await(pass1Started));

    // Deploy triggers POST /drain mid-pass.
    nowMs = T0 + 30_000;
    const drainRes = await Effect.runPromise(coordinator.setDrain());
    expect(drainRes.draining).toBe(true);
    expect(drainRes.activePasses).toHaveLength(1);

    // Pass 1 stops cleanly at chunk boundary and finishes at T0 + 45_000.
    const pass1FinishMs = T0 + 45_000;
    nowMs = pass1FinishMs;
    await Effect.runPromise(Deferred.succeed(releasePass1, undefined));
    await Effect.runPromise(Fiber.join(pass1Fiber));

    const afterDrainStop = await Effect.runPromise(coordinator.getStatus());
    expect(afterDrainStop.active).toBeNull();
    // Only the unfinished source (autorecycler) was re-queued; published speedys was NOT re-queued!
    expect(afterDrainStop.queued).toHaveLength(1);
    expect(afterDrainStop.queued[0]?.sources).toEqual(["autorecycler"]);
    expect(afterDrainStop.queued[0]?.republish).toBe(true);
    expect(afterDrainStop.queued[0]?.notBefore).toBe(pass1FinishMs + CHECKPOINT_RESUME_DELAY_MS);
    expect(mem.getAlarmAt()).toBe(T0 + 30_000 + DEFAULT_DRAIN_TTL_MS);

    // Suppose DELETE /drain arrives only 3 seconds after pass 1 stopped (< 15s checkpoint resume delay).
    nowMs = pass1FinishMs + 3_000;
    const clearedEarly = await Effect.runPromise(coordinator.clearDrain());
    expect(clearedEarly.draining).toBe(false);
    expect(clearedEarly.resumedPasses).toHaveLength(1);
    // Alarm MUST be scheduled at notBefore (>= 15s after pass1FinishMs), NOT immediately at +3s!
    expect(mem.getAlarmAt()).toBe(pass1FinishMs + CHECKPOINT_RESUME_DELAY_MS);

    // If alarm fires 1ms before notBefore, it re-arms for notBefore and does NOT run early / no-op.
    nowMs = pass1FinishMs + CHECKPOINT_RESUME_DELAY_MS - 1;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());
    expect(calls).toHaveLength(1);
    expect(mem.getAlarmAt()).toBe(pass1FinishMs + CHECKPOINT_RESUME_DELAY_MS);

    // At exactly pass1FinishMs + CHECKPOINT_RESUME_DELAY_MS, alarm runs the resumed pass!
    nowMs = pass1FinishMs + CHECKPOINT_RESUME_DELAY_MS;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    expect(calls).toHaveLength(2);
    expect(calls[1]?.sources).toEqual(["autorecycler"]);
    expect(calls[1]?.republish).toBe(true);
    expect(calls[1]?.startedAt).toBe(pass1FinishMs + CHECKPOINT_RESUME_DELAY_MS);
  });

  test("drained operator pass auto-resumes at drainUntil expiry even if DELETE /drain is never called", async () => {
    let nowMs = T0;
    const mem = createMemoryDoStorage();
    const pass1Started = Effect.runSync(Deferred.make<void>());
    const releasePass1 = Effect.runSync(Deferred.make<void>());
    const ranCount: number[] = [];

    const coordinator = Effect.runSync(
      createOperatorPassCoordinator({
        storage: mem.storage,
        now: () => Effect.sync(() => nowMs),
        runPass: () =>
          Effect.gen(function* () {
            ranCount.push(nowMs);

            if (ranCount.length === 1) {
              yield* Deferred.succeed(pass1Started, undefined);
              yield* Deferred.await(releasePass1);

              return {
                status: "ok",
                dueCount: 1,
                processedCount: 1,
                drained: true,
                outcomes: [
                  {
                    source: "autorecycler",
                    runId: "run-1",
                    status: "held",
                    error: CHECKPOINT_RESUME_ERROR,
                  },
                ],
              } satisfies OperatorPassResultSummary;
            }

            return {
              status: "ok",
              dueCount: 1,
              processedCount: 1,
              drained: false,
              outcomes: [
                {
                  source: "autorecycler",
                  runId: "run-2",
                  status: "published",
                  accepted: 100,
                  observed: 100,
                  yards: 1,
                },
              ],
            } satisfies OperatorPassResultSummary;
          }),
      }),
    );

    await Effect.runPromise(
      coordinator.enqueue({ day: DAY, sources: ["autorecycler"], republish: true }),
    );

    mem.clearAlarmForFire();
    const pass1Fiber = Effect.runFork(coordinator.alarm());
    await Effect.runPromise(Deferred.await(pass1Started));

    nowMs = T0 + 10_000;
    await Effect.runPromise(coordinator.setDrain(DEFAULT_DRAIN_TTL_MS));
    const expectedExpiry = nowMs + DEFAULT_DRAIN_TTL_MS;

    nowMs = T0 + 25_000;
    await Effect.runPromise(Deferred.succeed(releasePass1, undefined));
    await Effect.runPromise(Fiber.join(pass1Fiber));

    expect(mem.getAlarmAt()).toBe(expectedExpiry);

    // Simulate crashed deploy.yml: DELETE /drain never runs; alarm fires at drainUntil expiry.
    nowMs = expectedExpiry;
    mem.clearAlarmForFire();
    await Effect.runPromise(coordinator.alarm());

    expect(ranCount).toEqual([T0, expectedExpiry]);
    const finalStatus = await Effect.runPromise(coordinator.getStatus());
    expect(finalStatus.active).toBeNull();
    expect(finalStatus.queued).toEqual([]);
    expect(finalStatus.drainUntil).toBeNull();
  });
});

describe("census-driver chunk boundary drain vs staging/publishing immunity", () => {
  test("running crawl stops at next chunk boundary when draining, saves checkpoint, charges 0 failed_attempts, and resumes cleanly after 15s", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();
    const yesterday = new Date(now - DAY_MS).toISOString().slice(0, 10);

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const store = createMemoryCheckpointStore();
        const v1 = makeVehicle("1HGCM82633A000001", yesterday);
        const v2 = makeVehicle("1HGCM82633A000002", yesterday);
        const seenCursors: unknown[] = [];
        let draining = false;

        const runner = {
          runChunk: (req: ChunkRequest): Effect.Effect<ChunkResponse> =>
            Effect.sync(() => {
              seenCursors.push(req.cursor ?? null);

              if (req.cursor === undefined) {
                // Drain flips active while chunk 1 is executing!
                draining = true;

                return {
                  source: "speedys" as const,
                  status: "paused" as const,
                  terminal: false,
                  cursor: { page: 2 },
                  pagesProcessed: 1,
                  raw: 1,
                  processed: 1,
                  duplicateVehicles: 0,
                  rejected: 0,
                  yards: [makeYard("main")],
                  vehicles: [v1],
                  observedVins: [{ vin: v1.vin, locationCode: "main" }],
                  errors: [],
                };
              }

              return {
                source: "speedys" as const,
                status: "complete" as const,
                terminal: true,
                cursor: { page: 3 },
                pagesProcessed: 1,
                raw: 1,
                processed: 1,
                duplicateVehicles: 0,
                rejected: 0,
                yards: [makeYard("main")],
                vehicles: [v2],
                observedVins: [{ vin: v2.vin, locationCode: "main" }],
                errors: [],
              };
            }),
        };

        // Pass 1 stops cleanly after chunk 1 without dispatching chunk 2.
        const pass1 = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "drain-pass-1",
          runner,
          progressStore: store,
          shouldDrain: () => Effect.sync(() => draining),
        });

        expect(pass1).toEqual({
          source: "speedys",
          day: today,
          runId: "drain-pass-1",
          status: "held",
          error: CHECKPOINT_RESUME_ERROR,
        });
        expect(seenCursors).toEqual([null]);
        expect(store.checkpoints.has(`${today}:speedys`)).toBe(true);

        const [afterPass1] = yield* listSourceDays(today);
        expect(afterPass1?.attempts).toBe(1);
        expect(afterPass1?.failedAttempts).toBe(0);
        expect(afterPass1?.lastError).toBe(CHECKPOINT_RESUME_ERROR);
        expect(afterPass1?.lastCompletedAt).not.toBeNull();

        if (!afterPass1) throw new Error("Expected ingestion_source_day row after drained pass");

        // Confirm source is NOT due immediately before 15s delay, and IS due at +15s!
        const completedAt = afterPass1.lastCompletedAt ?? now;
        expect(
          dueSources({
            days: [afterPass1],
            enabledSources: ["speedys"],
            pausedSources: new Set(),
            nowMs: completedAt + CHECKPOINT_RESUME_DELAY_MS - 1,
          }),
        ).toEqual([]);
        expect(
          dueSources({
            days: [afterPass1],
            enabledSources: ["speedys"],
            pausedSources: new Set(),
            nowMs: completedAt + CHECKPOINT_RESUME_DELAY_MS,
          }),
        ).toEqual(["speedys"]);

        // Simulate 15s elapsed and drain cleared; Pass 2 resumes at cursor { page: 2 } and publishes!
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - ${CHECKPOINT_RESUME_DELAY_MS + 1_000},
              last_completed_at = last_completed_at - ${CHECKPOINT_RESUME_DELAY_MS + 1_000}
          WHERE source = 'speedys' AND day = ${today}::date`;

        draining = false;

        const pass2 = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "drain-pass-2",
          runner,
          progressStore: store,
          shouldDrain: () => Effect.sync(() => draining),
        });

        expect(pass2).toMatchObject({
          status: "published",
          accepted: 2,
          observed: 2,
          yards: 1,
        });
        expect(seenCursors).toEqual([null, { page: 2 }]);
        expect(yield* publishedRunForDay("speedys", today)).toBe("drain-pass-2");
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("staging and publishing ignore drain and always run to completion", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();
    const yesterday = new Date(now - DAY_MS).toISOString().slice(0, 10);

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const store = createMemoryCheckpointStore();
        const v1 = makeVehicle("1HGCM82633A000001", yesterday);
        const v2 = makeVehicle("1HGCM82633A000002", yesterday);
        let draining = false;

        const runner = {
          runChunk: (): Effect.Effect<ChunkResponse> =>
            Effect.sync(() => {
              // Drain activates during the final chunk just before staging & publishing!
              draining = true;

              return {
                source: "speedys" as const,
                status: "complete" as const,
                terminal: true,
                cursor: { done: true },
                pagesProcessed: 1,
                raw: 2,
                processed: 2,
                duplicateVehicles: 0,
                rejected: 0,
                yards: [makeYard("main")],
                vehicles: [v1, v2],
                observedVins: [
                  { vin: v1.vin, locationCode: "main" },
                  { vin: v2.vin, locationCode: "main" },
                ],
                errors: [],
              };
            }),
        };

        const outcome = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "stage-publish-drain-1",
          runner,
          progressStore: store,
          shouldDrain: () => Effect.sync(() => draining),
        });

        // Must ignore drain once crawling is complete and finish staging + publishing!
        expect(outcome).toMatchObject({
          status: "published",
          accepted: 2,
          observed: 2,
          yards: 1,
        });
        expect(yield* publishedRunForDay("speedys", today)).toBe("stage-publish-drain-1");
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("deferred publish checkpoint ignores active drain and completes publish without re-crawling", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();
    const yesterday = new Date(now - DAY_MS).toISOString().slice(0, 10);

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const store = createMemoryCheckpointStore();
        const v1 = makeVehicle("1HGCM82633A000001", yesterday);
        const v2 = makeVehicle("1HGCM82633A000002", yesterday);
        let chunkCalls = 0;

        const runner = {
          runChunk: (): Effect.Effect<ChunkResponse> =>
            Effect.sync(() => {
              chunkCalls += 1;

              return {
                source: "speedys" as const,
                status: "complete" as const,
                terminal: true,
                cursor: { done: true },
                pagesProcessed: 1,
                raw: 2,
                processed: 2,
                duplicateVehicles: 0,
                rejected: 0,
                yards: [makeYard("main")],
                vehicles: [v1, v2],
                observedVins: [
                  { vin: v1.vin, locationCode: "main" },
                  { vin: v2.vin, locationCode: "main" },
                ],
                errors: [],
              };
            }),
        };

        // Pass 1 crawls and stages, then defers publish past soft deadline.
        const pass1 = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "defer-stage-1",
          runner,
          deadlineMs: now - 1,
          progressStore: store,
        });

        expect(pass1.status).toBe("held");
        expect(chunkCalls).toBe(1);
        expect(store.checkpoints.get(`${today}:speedys`)?.pendingPublish?.runId).toBe(
          "defer-stage-1",
        );

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - ${CHECKPOINT_RESUME_DELAY_MS + 1_000},
              last_completed_at = last_completed_at - ${CHECKPOINT_RESUME_DELAY_MS + 1_000}
          WHERE source = 'speedys' AND day = ${today}::date`;

        // Pass 2 runs with shouldDrain() === true: deferred publish ignores drain and commits!
        const pass2 = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "defer-publish-2",
          runner,
          progressStore: store,
          shouldDrain: () => Effect.succeed(true),
        });

        expect(pass2).toMatchObject({
          status: "published",
          accepted: 2,
          observed: 2,
          yards: 1,
        });
        expect(chunkCalls).toBe(1);
        expect(yield* publishedRunForDay("speedys", today)).toBe("defer-stage-1");
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });
});
