import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Layer, Logger, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { RESUME_DAYS, HARD_PASS_TIMEOUT_MS } from "../ingestion-worker.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { IngestionDay } from "./contracts.ts";
import {
  inspectProgressCheckpoint,
  storeProgressCheckpoint,
  type HandoffBucket,
  type ProgressCheckpointV1,
  type ProgressCheckpointV2,
} from "./handoff-store.ts";
import {
  ABANDONED_STAGING_MIN_AGE_DAYS,
  cleanupAbandonedStaging,
  effectiveMinAgeDays,
  runCronStagingCleanup,
  shouldRunStagingCleanup,
} from "./staging-cleanup.ts";

const SHA = "a".repeat(64);

const runDb = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient | PgliteClient.PgliteClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createSourceCensus;
      yield* createIngestionSourceDay;
      yield* addIngestionSourceDayFailedAttempts;

      return yield* eff;
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

function fakeBucket(initial?: Record<string, string>): HandoffBucket {
  const objects = new Map<string, string>(Object.entries(initial ?? {}));

  return {
    put: (key, value) => {
      objects.set(key, value);

      return Effect.succeed(null);
    },
    get: (key) => {
      const value = objects.get(key);

      if (value === undefined) return Effect.succeed(null);

      return Effect.succeed({ text: () => Effect.succeed(value) });
    },
    delete: (keys) => {
      const list = Array.isArray(keys) ? keys : [keys];

      for (const key of list) objects.delete(key);

      return Effect.void;
    },
  };
}

const seedCensusRun = Effect.fnUntraced(function* (params: {
  readonly source: string;
  readonly day: string;
  readonly runId: string;
  readonly sealed?: boolean;
  readonly vehicles?: number;
  readonly observations?: number;
  readonly yards?: number;
  readonly parts?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const plan = JSON.stringify({ source: params.source, day: params.day, runId: params.runId });

  const receipt = params.sealed
    ? JSON.stringify({
        source: params.source,
        day: params.day,
        runId: params.runId,
        closureSha256: SHA,
        accepted: params.vehicles ?? 0,
        observed: params.observations ?? 0,
        yards: params.yards ?? 0,
        committedAt: 1_700_000_000_000,
      })
    : null;

  yield* sql`INSERT INTO inventory.source_census(source, day, run_id, closure_sha256, plan, receipt)
    VALUES(${params.source}, ${params.day}::date, ${params.runId}, ${SHA}, ${plan}::jsonb, ${receipt}::jsonb)`;

  const partCount = params.parts ?? 1;

  for (let ordinal = 0; ordinal < partCount; ordinal += 1) {
    yield* sql`INSERT INTO inventory.source_census_part(
        source, day, run_id, ordinal, reported_duplicates, raw, processed, rejected, sha256
      )
      VALUES(${params.source}, ${params.day}::date, ${params.runId}, ${ordinal}, 0, 10, 10, 0, ${SHA})`;
  }

  const yardCount = params.yards ?? 1;

  for (let i = 0; i < yardCount; i += 1) {
    const code = `yard-${i}`;
    const data = JSON.stringify({ source: params.source, code, name: `Yard ${i}` });

    yield* sql`INSERT INTO inventory.source_census_yard(source, day, run_id, code, ordinal, data)
      VALUES(${params.source}, ${params.day}::date, ${params.runId}, ${code}, 0, ${data}::jsonb)`;
  }

  const vehicleCount = params.vehicles ?? 3;

  for (let i = 0; i < vehicleCount; i += 1) {
    const vin = `VIN${String(i).padStart(14, "0")}`;
    const data = JSON.stringify({ source: params.source, vin, locationCode: "yard-0" });

    yield* sql`INSERT INTO inventory.source_census_vehicle(
        source, day, run_id, vin, code, ordinal, position, arrival_ms, data
      )
      VALUES(${params.source}, ${params.day}::date, ${params.runId}, ${vin}, 'yard-0', 0, ${i}, NULL, ${data}::jsonb)`;
  }

  const observationCount = params.observations ?? 3;

  for (let i = 0; i < observationCount; i += 1) {
    const vin = `VIN${String(i).padStart(14, "0")}`;

    yield* sql`INSERT INTO inventory.source_census_observation(source, day, run_id, vin, code)
      VALUES(${params.source}, ${params.day}::date, ${params.runId}, ${vin}, 'yard-0')`;
  }
});

const countRunRows = Effect.fnUntraced(function* (params: {
  readonly source: string;
  readonly day: string;
  readonly runId: string;
}) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    census: number;
    parts: number;
    vehicles: number;
    observations: number;
    yards: number;
  }>`SELECT
    (SELECT count(*)::integer FROM inventory.source_census
      WHERE source = ${params.source} AND day = ${params.day}::date AND run_id = ${params.runId}) AS census,
    (SELECT count(*)::integer FROM inventory.source_census_part
      WHERE source = ${params.source} AND day = ${params.day}::date AND run_id = ${params.runId}) AS parts,
    (SELECT count(*)::integer FROM inventory.source_census_vehicle
      WHERE source = ${params.source} AND day = ${params.day}::date AND run_id = ${params.runId}) AS vehicles,
    (SELECT count(*)::integer FROM inventory.source_census_observation
      WHERE source = ${params.source} AND day = ${params.day}::date AND run_id = ${params.runId}) AS observations,
    (SELECT count(*)::integer FROM inventory.source_census_yard
      WHERE source = ${params.source} AND day = ${params.day}::date AND run_id = ${params.runId}) AS yards`;

  if (!row) throw new Error("Expected count row");

  return row;
});

describe("abandoned staging cleanup", () => {
  test("effectiveMinAgeDays enforces strictly > 4 days and stays safely above RESUME_DAYS", () => {
    expect(ABANDONED_STAGING_MIN_AGE_DAYS).toBe(4);
    expect(RESUME_DAYS.urgiis).toBe(2);
    expect(effectiveMinAgeDays(ABANDONED_STAGING_MIN_AGE_DAYS, RESUME_DAYS)).toBe(4);
    expect(effectiveMinAgeDays(2, RESUME_DAYS)).toBe(4);
    expect(effectiveMinAgeDays(4, { urgiis: 5 })).toBe(7);
  });

  test("shouldRunStagingCleanup skips cleanup when a cron pass is near the hard timeout", () => {
    const start = 1_700_000_000_000;

    expect(
      shouldRunStagingCleanup({
        nowMs: start + 30_000,
        passStartedAtMs: start,
        hardPassTimeoutMs: HARD_PASS_TIMEOUT_MS,
      }),
    ).toBe(true);

    expect(
      shouldRunStagingCleanup({
        nowMs: start + HARD_PASS_TIMEOUT_MS - 30_000,
        passStartedAtMs: start,
        hardPassTimeoutMs: HARD_PASS_TIMEOUT_MS,
      }),
    ).toBe(false);
  });

  test("cleans staged vehicles, observations, and yards of an eligible >4-day-old unsealed run in small batches while preserving source_census and source_census_part", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const bucket = fakeBucket();
    const logMessages: unknown[] = [];

    const captureLogger = Logger.make((options) => {
      logMessages.push(options.message);
    });

    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedCensusRun({
          source: "urgiis",
          day: "2026-12-21", // 5 days old (> 4 days)
          runId: "urgiis-abandoned-old",
          vehicles: 7,
          observations: 5,
          yards: 3,
          parts: 2,
        });

        // First sweep with tight batch budget: batchSize=2, maxBatches=4 -> deletes 4 batches then stops cleanly.
        const sweep1 = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
          batchSize: 2,
          maxBatches: 4,
          maxRuns: 5,
        });

        const midCounts = yield* countRunRows({
          source: "urgiis",
          day: "2026-12-21",
          runId: "urgiis-abandoned-old",
        });

        // Second sweep drains the rest.
        const sweep2 = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
          batchSize: 2,
          maxBatches: 20,
          maxRuns: 5,
        });

        const finalCounts = yield* countRunRows({
          source: "urgiis",
          day: "2026-12-21",
          runId: "urgiis-abandoned-old",
        });

        // Third sweep sees no remaining staged rows and performs zero work.
        const sweep3 = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
          batchSize: 2,
          maxBatches: 20,
          maxRuns: 5,
        });

        return { sweep1, midCounts, sweep2, finalCounts, sweep3 };
      }).pipe(Effect.provide(Layer.succeed(Logger.CurrentLoggers, new Set([captureLogger])))),
    );

    expect(outcome.sweep1.budgetExhausted).toBe(true);
    expect(outcome.sweep1.totalBatches).toBe(4);
    expect(outcome.sweep1.runsCleaned).toHaveLength(1);
    expect(outcome.sweep1.runsCleaned[0]?.complete).toBe(false);
    expect(outcome.sweep1.totalVehiclesDeleted).toBe(7);
    expect(outcome.sweep1.totalObservationsDeleted).toBe(0);
    expect(outcome.sweep1.totalYardsDeleted).toBe(0);
    expect(outcome.midCounts).toEqual({
      census: 1,
      parts: 2,
      vehicles: 0,
      observations: 5,
      yards: 3,
    });

    expect(outcome.sweep2.budgetExhausted).toBe(false);
    expect(outcome.sweep2.runsCleaned).toHaveLength(1);
    expect(outcome.sweep2.runsCleaned[0]).toMatchObject({
      source: "urgiis",
      day: "2026-12-21",
      runId: "urgiis-abandoned-old",
      vehiclesDeleted: 0,
      observationsDeleted: 5,
      yardsDeleted: 3,
      complete: true,
    });
    expect(outcome.finalCounts).toEqual({
      census: 1,
      parts: 2,
      vehicles: 0,
      observations: 0,
      yards: 0,
    });

    expect(outcome.sweep3.runsCleaned).toEqual([]);
    expect(outcome.sweep3.totalBatches).toBe(0);

    const serializedLogs = JSON.stringify(logMessages);
    expect(serializedLogs).toContain("urgiis-abandoned-old");
    expect(serializedLogs).toContain("totalVehiclesDeleted");
    expect(serializedLogs).toContain("totalObservationsDeleted");
    expect(serializedLogs).toContain("totalYardsDeleted");
  });

  test("never touches urgiis runs resumed on day 2 or day 3 (RESUME_DAYS.urgiis = 2) or runs exactly 4 days old", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const bucket = fakeBucket();

    const result = await runDb(
      Effect.gen(function* () {
        // Age 0 (day 1), Age 1 (day 2), Age 2 (day 3 / RESUME_DAYS.urgiis=2), Age 3, Age 4 (boundary)
        yield* seedCensusRun({ source: "urgiis", day: "2026-12-26", runId: "urgiis-day-1" });
        yield* seedCensusRun({ source: "urgiis", day: "2026-12-25", runId: "urgiis-day-2" });
        yield* seedCensusRun({ source: "urgiis", day: "2026-12-24", runId: "urgiis-day-3" });
        yield* seedCensusRun({ source: "urgiis", day: "2026-12-23", runId: "urgiis-age-3" });
        yield* seedCensusRun({ source: "urgiis", day: "2026-12-22", runId: "urgiis-age-4" });
        // Age 5 (strictly > 4 days old): eligible
        yield* seedCensusRun({ source: "urgiis", day: "2026-12-21", runId: "urgiis-age-5" });

        const summary = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
        });

        const day2 = yield* countRunRows({
          source: "urgiis",
          day: "2026-12-25",
          runId: "urgiis-day-2",
        });

        const day3 = yield* countRunRows({
          source: "urgiis",
          day: "2026-12-24",
          runId: "urgiis-day-3",
        });

        const age4 = yield* countRunRows({
          source: "urgiis",
          day: "2026-12-22",
          runId: "urgiis-age-4",
        });

        const age5 = yield* countRunRows({
          source: "urgiis",
          day: "2026-12-21",
          runId: "urgiis-age-5",
        });

        return { summary, day2, day3, age4, age5 };
      }),
    );

    expect(result.summary.runsCleaned.map((run) => run.runId)).toEqual(["urgiis-age-5"]);
    expect(result.day2).toEqual({ census: 1, parts: 1, vehicles: 3, observations: 3, yards: 1 });
    expect(result.day3).toEqual({ census: 1, parts: 1, vehicles: 3, observations: 3, yards: 1 });
    expect(result.age4).toEqual({ census: 1, parts: 1, vehicles: 3, observations: 3, yards: 1 });
    expect(result.age5).toEqual({ census: 1, parts: 1, vehicles: 0, observations: 0, yards: 0 });
  });

  test("protects runs referenced by last_run_id within active/resumable days (d.day >= currentDay - minAgeDays)", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const bucket = fakeBucket();

    const result = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* seedCensusRun({
          source: "byot",
          day: "2026-12-20",
          runId: "byot-active-4d-window",
        });
        yield* seedCensusRun({
          source: "calton",
          day: "2026-12-20",
          runId: "calton-active-today",
        });
        yield* seedCensusRun({
          source: "urgiis",
          day: "2026-12-24",
          runId: "urgiis-day-3-resumed",
        });
        yield* seedCensusRun({ source: "pyp", day: "2026-12-20", runId: "pyp-abandoned" });

        yield* sql`INSERT INTO inventory.ingestion_source_day
          (source, day, attempts, failed_attempts, published, validation_rejected, last_started_at, last_completed_at, last_run_id)
          VALUES
            ('byot', '2026-12-22', 1, 0, false, false, 1000, 2000, 'byot-active-4d-window'),
            ('calton', '2026-12-26', 1, 0, false, false, 1000, NULL, 'calton-active-today'),
            ('urgiis', '2026-12-24', 5, 0, false, false, 1000, 2000, 'urgiis-day-3-resumed'),
            ('pyp', '2026-12-20', 2, 1, false, false, 1000, 2000, 'pyp-newer-run')`;

        const summary = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
        });

        const byot = yield* countRunRows({
          source: "byot",
          day: "2026-12-20",
          runId: "byot-active-4d-window",
        });

        const calton = yield* countRunRows({
          source: "calton",
          day: "2026-12-20",
          runId: "calton-active-today",
        });

        const urgiis = yield* countRunRows({
          source: "urgiis",
          day: "2026-12-24",
          runId: "urgiis-day-3-resumed",
        });

        const pyp = yield* countRunRows({
          source: "pyp",
          day: "2026-12-20",
          runId: "pyp-abandoned",
        });

        return { summary, byot, calton, urgiis, pyp };
      }),
    );

    expect(result.summary.runsCleaned.map((run) => run.runId)).toEqual(["pyp-abandoned"]);
    expect(result.byot.vehicles).toBe(3);
    expect(result.calton.vehicles).toBe(3);
    expect(result.urgiis.vehicles).toBe(3);
    expect(result.pyp).toEqual({ census: 1, parts: 1, vehicles: 0, observations: 0, yards: 0 });
  });

  test("cleans a dead run that is still last_run_id of its own 5-day-old ingestion_source_day row, but not at 4 days old", async () => {
    const dayAtAge4 = Schema.decodeUnknownSync(IngestionDay)("2026-12-25");
    const dayAtAge5 = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const bucket = fakeBucket();

    const result = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* seedCensusRun({
          source: "hollanderstores",
          day: "2026-12-21",
          runId: "hs-final-attempt-2026-12-21",
          vehicles: 6,
          observations: 6,
          yards: 2,
          parts: 2,
        });

        yield* sql`INSERT INTO inventory.ingestion_source_day
          (source, day, attempts, failed_attempts, published, validation_rejected, last_started_at, last_completed_at, last_run_id)
          VALUES
            ('hollanderstores', '2026-12-21', 3, 3, false, false, 1000, 2000, 'hs-final-attempt-2026-12-21')`;

        // At 4 days old (2026-12-25 - 2026-12-21 = 4): NOT cleaned.
        const sweepAtAge4 = yield* cleanupAbandonedStaging({
          currentDay: dayAtAge4,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
        });

        const countsAtAge4 = yield* countRunRows({
          source: "hollanderstores",
          day: "2026-12-21",
          runId: "hs-final-attempt-2026-12-21",
        });

        // At 5 days old (2026-12-26 - 2026-12-21 = 5): IS cleaned despite still being last_run_id of its own expired day.
        const sweepAtAge5 = yield* cleanupAbandonedStaging({
          currentDay: dayAtAge5,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
        });

        const countsAtAge5 = yield* countRunRows({
          source: "hollanderstores",
          day: "2026-12-21",
          runId: "hs-final-attempt-2026-12-21",
        });

        return { sweepAtAge4, countsAtAge4, sweepAtAge5, countsAtAge5 };
      }),
    );

    expect(result.sweepAtAge4.runsCleaned).toEqual([]);
    expect(result.countsAtAge4).toEqual({
      census: 1,
      parts: 2,
      vehicles: 6,
      observations: 6,
      yards: 2,
    });

    expect(result.sweepAtAge5.runsCleaned).toHaveLength(1);
    expect(result.sweepAtAge5.runsCleaned[0]).toMatchObject({
      source: "hollanderstores",
      day: "2026-12-21",
      runId: "hs-final-attempt-2026-12-21",
      vehiclesDeleted: 6,
      observationsDeleted: 6,
      yardsDeleted: 2,
      complete: true,
    });
    expect(result.countsAtAge5).toEqual({
      census: 1,
      parts: 2,
      vehicles: 0,
      observations: 0,
      yards: 0,
    });
  });

  test("never touches a run referenced by a saved R2 checkpoint pendingPublish.runId or when R2 read fails (fail-closed)", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");

    const liveCheckpoint: ProgressCheckpointV2 = {
      version: 2,
      source: "urgiis",
      day: Schema.decodeUnknownSync(IngestionDay)("2026-12-20"),
      cursor: { done: true },
      pendingPublish: {
        source: "urgiis",
        day: "2026-12-20",
        runId: "urgiis-pending-run",
        closureSha256: SHA,
      },
      staged: true,
      pagesProcessed: 1,
      raw: 3,
      processed: 3,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles: [],
      observed: [],
      streamedParts: [],
      vinYards: [],
    };

    const baseBucket = fakeBucket({
      "progress/v2/2026-12-20/byot.json": "{not valid json",
      "progress/v2/2026-12-20/calton.json": "",
    });

    await Effect.runPromise(storeProgressCheckpoint(baseBucket, liveCheckpoint));

    const flakyBucket: HandoffBucket = {
      ...baseBucket,
      get: (key) => {
        if (key === "progress/v2/2026-12-20/pyp.json") {
          return Effect.fail(new Error("R2 transient 503"));
        }

        return baseBucket.get(key);
      },
    };

    const result = await runDb(
      Effect.gen(function* () {
        // Protected by live v2 pendingPublish.runId
        yield* seedCensusRun({ source: "urgiis", day: "2026-12-20", runId: "urgiis-pending-run" });
        // Same (source, day) as live checkpoint, but DIFFERENT runId -> eligible!
        yield* seedCensusRun({
          source: "urgiis",
          day: "2026-12-20",
          runId: "urgiis-older-superseded-run",
        });
        // Protected fail-closed because R2 read throws an error
        yield* seedCensusRun({ source: "pyp", day: "2026-12-20", runId: "pyp-r2-error" });
        // Protected fail-closed because R2 manifest JSON is corrupt
        yield* seedCensusRun({ source: "byot", day: "2026-12-20", runId: "byot-corrupt-r2" });
        // Empty string tombstone from cleared checkpoint -> treated as absent -> eligible!
        yield* seedCensusRun({ source: "calton", day: "2026-12-20", runId: "calton-cleared-r2" });

        const summary = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(flakyBucket, day, source),
        });

        return {
          summary,
          urgiisPending: yield* countRunRows({
            source: "urgiis",
            day: "2026-12-20",
            runId: "urgiis-pending-run",
          }),
          urgiisSuperseded: yield* countRunRows({
            source: "urgiis",
            day: "2026-12-20",
            runId: "urgiis-older-superseded-run",
          }),
          pyp: yield* countRunRows({
            source: "pyp",
            day: "2026-12-20",
            runId: "pyp-r2-error",
          }),
          byot: yield* countRunRows({
            source: "byot",
            day: "2026-12-20",
            runId: "byot-corrupt-r2",
          }),
          calton: yield* countRunRows({
            source: "calton",
            day: "2026-12-20",
            runId: "calton-cleared-r2",
          }),
        };
      }),
    );

    expect(result.summary.runsCleaned.map((run) => run.runId).sort()).toEqual([
      "calton-cleared-r2",
      "urgiis-older-superseded-run",
    ]);

    expect(result.summary.runsSkipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ runId: "urgiis-pending-run", reason: "live_checkpoint" }),
        expect.objectContaining({ runId: "pyp-r2-error", reason: "checkpoint_unreadable" }),
        expect.objectContaining({ runId: "byot-corrupt-r2", reason: "checkpoint_unreadable" }),
      ]),
    );

    expect(result.urgiisPending.vehicles).toBe(3);
    expect(result.pyp.vehicles).toBe(3);
    expect(result.byot.vehicles).toBe(3);
    expect(result.urgiisSuperseded.vehicles).toBe(0);
    expect(result.calton.vehicles).toBe(0);
  });

  test("never touches a sealed run (receipt IS NOT NULL)", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const bucket = fakeBucket();

    const result = await runDb(
      Effect.gen(function* () {
        yield* seedCensusRun({
          source: "urgiis",
          day: "2026-12-19",
          runId: "urgiis-sealed-old",
          sealed: true,
        });

        const summary = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
        });

        const sealedCounts = yield* countRunRows({
          source: "urgiis",
          day: "2026-12-19",
          runId: "urgiis-sealed-old",
        });

        return { summary, sealedCounts };
      }),
    );

    expect(result.summary.runsCleaned).toEqual([]);
    expect(result.sealedCounts).toEqual({
      census: 1,
      parts: 1,
      vehicles: 3,
      observations: 3,
      yards: 1,
    });
  });

  test("runs completely outside the publish advisory lock and without LOCK TABLE or transactions", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const bucket = fakeBucket();
    const executedSql: string[] = [];

    const summary = await runDb(
      Effect.gen(function* () {
        yield* seedCensusRun({
          source: "byot",
          day: "2026-12-19",
          runId: "byot-lock-free-check",
          vehicles: 5,
          observations: 4,
          yards: 2,
        });

        const { pglite } = yield* PgliteClient.PgliteClient;
        const rawQuery = pglite.query.bind(pglite);

        pglite.query = async <T>(...args: Parameters<typeof rawQuery>) => {
          const [stmt] = args;
          executedSql.push(stmt);

          return rawQuery<T>(...args);
        };

        return yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
          batchSize: 2,
          maxBatches: 20,
        });
      }),
    );

    expect(summary.totalVehiclesDeleted).toBe(5);
    expect(summary.totalObservationsDeleted).toBe(4);
    expect(summary.totalYardsDeleted).toBe(2);
    expect(executedSql.length).toBeGreaterThan(0);

    for (const stmt of executedSql) {
      expect(stmt).not.toMatch(/pg_advisory/iu);
      expect(stmt).not.toMatch(/LOCK\s+TABLE/iu);
      expect(stmt).not.toMatch(/FOR\s+UPDATE/iu);
      expect(stmt).not.toMatch(/^\s*BEGIN\b/iu);
    }
  });

  test("inspects v1 checkpoint manifests without reading vehicle part payloads and caches per source/day", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const requestedKeys: string[] = [];

    const v1Manifest: ProgressCheckpointV1 = {
      version: 1,
      source: "hollanderstores",
      day: Schema.decodeUnknownSync(IngestionDay)("2026-12-20"),
      cursor: { done: true },
      pendingPublish: {
        source: "hollanderstores",
        day: "2026-12-20",
        runId: "hs-v1-pending",
        closureSha256: SHA,
      },
      pagesProcessed: 2,
      raw: 100,
      processed: 100,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles: [],
      observed: [],
      vehicleParts: 3,
    };

    const baseBucket = fakeBucket({
      "progress/v2/2026-12-20/hollanderstores.json": JSON.stringify(v1Manifest),
    });

    const spyBucket: HandoffBucket = {
      ...baseBucket,
      get: (key) => {
        requestedKeys.push(key);

        return baseBucket.get(key);
      },
    };

    const result = await runDb(
      Effect.gen(function* () {
        yield* seedCensusRun({
          source: "hollanderstores",
          day: "2026-12-20",
          runId: "hs-v1-pending",
        });
        yield* seedCensusRun({
          source: "hollanderstores",
          day: "2026-12-20",
          runId: "hs-v1-abandoned",
        });

        const summary = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(spyBucket, day, source),
        });

        return {
          summary,
          pending: yield* countRunRows({
            source: "hollanderstores",
            day: "2026-12-20",
            runId: "hs-v1-pending",
          }),
          abandoned: yield* countRunRows({
            source: "hollanderstores",
            day: "2026-12-20",
            runId: "hs-v1-abandoned",
          }),
        };
      }),
    );

    expect(requestedKeys).toEqual(["progress/v2/2026-12-20/hollanderstores.json"]);
    expect(result.summary.runsCleaned.map((run) => run.runId)).toEqual(["hs-v1-abandoned"]);
    expect(result.summary.runsSkipped).toEqual([
      {
        source: "hollanderstores",
        day: "2026-12-20",
        runId: "hs-v1-pending",
        reason: "live_checkpoint",
      },
    ]);
    expect(result.pending.vehicles).toBe(3);
    expect(result.abandoned.vehicles).toBe(0);
  });

  test("runCronStagingCleanup skips near hard timeout and never fails cron when cleanup errors", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const bucket = fakeBucket();

    const result = await runDb(
      Effect.gen(function* () {
        yield* seedCensusRun({
          source: "pyp",
          day: "2026-12-19",
          runId: "pyp-cron-test",
        });

        const { pglite } = yield* PgliteClient.PgliteClient;
        const rawQuery = pglite.query.bind(pglite);
        let queryCount = 0;

        pglite.query = async <T>(...args: Parameters<typeof rawQuery>) => {
          queryCount += 1;

          return rawQuery<T>(...args);
        };

        // Pass already near HARD_PASS_TIMEOUT_MS -> skips without touching Postgres.
        const skipped = yield* runCronStagingCleanup({
          currentDay,
          passStartedAtMs: Date.now() - (HARD_PASS_TIMEOUT_MS - 10_000),
          hardPassTimeoutMs: HARD_PASS_TIMEOUT_MS,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
        });

        const queriesWhenSkipped = queryCount;

        // Simulate transient DB failure during cleanup -> returns null without failing cron.
        pglite.query = async () => {
          throw new Error("Transient database connection drop");
        };

        const failedSafely = yield* runCronStagingCleanup({
          currentDay,
          passStartedAtMs: Date.now(),
          hardPassTimeoutMs: HARD_PASS_TIMEOUT_MS,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
        });

        // Restore DB -> bounded cron sweep succeeds.
        pglite.query = rawQuery;

        const cleaned = yield* runCronStagingCleanup({
          currentDay,
          passStartedAtMs: Date.now(),
          hardPassTimeoutMs: HARD_PASS_TIMEOUT_MS,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
        });

        return { skipped, queriesWhenSkipped, failedSafely, cleaned };
      }),
    );

    expect(result.skipped).toBeNull();
    expect(result.queriesWhenSkipped).toBe(0);
    expect(result.failedSafely).toBeNull();
    expect(result.cleaned?.runsCleaned.map((run) => run.runId)).toEqual(["pyp-cron-test"]);
  });
});
