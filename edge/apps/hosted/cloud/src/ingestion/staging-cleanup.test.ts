import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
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
import { HANDOFF_SNAPSHOTS_LIFECYCLE_RULES } from "./handoff-bucket.ts";
import {
  inspectProgressCheckpoint,
  storeProgressCheckpoint,
  type HandoffBucket,
  type ProgressCheckpointV1,
  type ProgressCheckpointV2,
} from "./handoff-store.ts";
import {
  STAGING_CLEANUP_ARCHIVE_PREFIX,
  stagingCleanupArchiveManifestKey,
} from "./staging-cleanup-archive.ts";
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

interface FakeBucketState extends HandoffBucket {
  readonly objects: Map<string, { readonly bytes: Uint8Array; readonly etag: string }>;
  readonly putKeys: string[];
  readonly getKeys: string[];
}

function toBytes(value: string | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? new Uint8Array(value) : new TextEncoder().encode(value);
}

function fakeBucket(initial?: Record<string, string | Uint8Array>): FakeBucketState {
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly etag: string }>();
  const putKeys: string[] = [];
  const getKeys: string[] = [];
  let version = 0;

  for (const [key, value] of Object.entries(initial ?? {})) {
    version += 1;
    objects.set(key, { bytes: toBytes(value), etag: `etag-${version}` });
  }

  return {
    objects,
    putKeys,
    getKeys,
    put: (key, value, options) => {
      putKeys.push(key);
      const current = objects.get(key);
      const onlyIf = options?.onlyIf;

      if (onlyIf?.etagDoesNotMatch === "*" && current !== undefined) {
        return Effect.succeed(null);
      }

      if (
        onlyIf?.etagMatches !== undefined &&
        (current === undefined || current.etag !== onlyIf.etagMatches)
      ) {
        return Effect.succeed(null);
      }

      version += 1;
      const etag = `etag-${version}`;
      objects.set(key, { bytes: toBytes(value), etag });

      return Effect.succeed({ key, etag });
    },
    get: (key) => {
      getKeys.push(key);
      const entry = objects.get(key);

      if (entry === undefined) return Effect.succeed(null);

      const copy = new Uint8Array(entry.bytes);

      return Effect.succeed({
        etag: entry.etag,
        text: () => Effect.succeed(new TextDecoder().decode(copy)),
        arrayBuffer: () =>
          Effect.succeed(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
      });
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
          archiveBucket: bucket,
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
          archiveBucket: bucket,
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
          archiveBucket: bucket,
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
          archiveBucket: bucket,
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
          archiveBucket: bucket,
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
          archiveBucket: bucket,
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
          archiveBucket: bucket,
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
          archiveBucket: flakyBucket,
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
          archiveBucket: bucket,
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
          archiveBucket: bucket,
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
          archiveBucket: fakeBucket(),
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
          archiveBucket: bucket,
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
          archiveBucket: bucket,
        });

        // Restore DB -> bounded cron sweep succeeds.
        pglite.query = rawQuery;

        const cleaned = yield* runCronStagingCleanup({
          currentDay,
          passStartedAtMs: Date.now(),
          hardPassTimeoutMs: HARD_PASS_TIMEOUT_MS,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
          archiveBucket: bucket,
        });

        return { skipped, queriesWhenSkipped, failedSafely, cleaned };
      }),
    );

    expect(result.skipped).toBeNull();
    expect(result.queriesWhenSkipped).toBe(0);
    expect(result.failedSafely).toBeNull();
    expect(result.cleaned?.runsCleaned.map((run) => run.runId)).toEqual(["pyp-cron-test"]);
  });

  test("HandoffSnapshots lifecycle rules expire staging-cleanup-archive/v1/ after 30 days", () => {
    const rule = HANDOFF_SNAPSHOTS_LIFECYCLE_RULES.find(
      (entry) => entry.id === "expire-staging-cleanup-archives",
    );

    expect(rule).toEqual({
      id: "expire-staging-cleanup-archives",
      prefix: STAGING_CLEANUP_ARCHIVE_PREFIX,
      deleteObjectsTransition: {
        condition: { type: "Age", maxAge: 30 * 24 * 60 * 60 },
      },
    });
    expect(STAGING_CLEANUP_ARCHIVE_PREFIX).toBe("staging-cleanup-archive/v1/");
  });

  test("exports every row compressed to R2 with exact counts and SHA-256 and reads back complete strictly before the first delete", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
    const runDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-16");
    const runId = "cf-hollanderstores-2026-12-16-export-check";
    const baseBucket = fakeBucket();
    const timeline: string[] = [];

    const tracedBucket: HandoffBucket = {
      ...baseBucket,
      put: (key, value, options) => {
        if (key.startsWith(STAGING_CLEANUP_ARCHIVE_PREFIX)) {
          timeline.push(
            `r2:put:${key.endsWith(".manifest.json") || key.endsWith("/manifest.json") ? "manifest" : "archive"}`,
          );
        }

        return baseBucket.put(key, value, options);
      },
      get: (key) => {
        if (key.startsWith(STAGING_CLEANUP_ARCHIVE_PREFIX)) {
          timeline.push(`r2:get:${key.endsWith("/manifest.json") ? "manifest" : "archive"}`);
        }

        return baseBucket.get(key);
      },
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* seedCensusRun({
          source: "hollanderstores",
          day: runDay,
          runId,
          vehicles: 6,
          observations: 7,
          yards: 2,
          parts: 2,
        });

        // Set a concrete non-null arrival_ms on one vehicle to verify exact bigint preservation.
        yield* sql`UPDATE inventory.source_census_vehicle
          SET arrival_ms = 1797449892906
          WHERE source = 'hollanderstores' AND day = ${runDay}::date AND run_id = ${runId} AND vin = 'VIN00000000000000'`;

        const { pglite } = yield* PgliteClient.PgliteClient;
        const rawQuery = pglite.query.bind(pglite);

        pglite.query = async <T>(...args: Parameters<typeof rawQuery>) => {
          const [stmt] = args;

          if (/DELETE\s+FROM\s+inventory\.source_census_/iu.test(stmt)) {
            timeline.push("sql:delete");
          }

          return rawQuery<T>(...args);
        };

        const summary = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(tracedBucket, day, source),
          archiveBucket: tracedBucket,
          batchSize: 3,
          maxBatches: 20,
        });

        const remaining = yield* countRunRows({
          source: "hollanderstores",
          day: runDay,
          runId,
        });

        return { summary, remaining };
      }),
    );

    expect(outcome.summary.runsCleaned).toHaveLength(1);
    const cleaned = outcome.summary.runsCleaned[0];
    expect(cleaned).toBeDefined();
    expect(cleaned?.archiveStatus).toBe("exported");
    expect(cleaned?.archiveKey.startsWith(STAGING_CLEANUP_ARCHIVE_PREFIX)).toBe(true);
    expect(cleaned?.archiveManifestKey).toBe(
      stagingCleanupArchiveManifestKey(runDay, "hollanderstores", runId),
    );
    expect(outcome.remaining).toEqual({
      census: 1,
      parts: 2,
      vehicles: 0,
      observations: 0,
      yards: 0,
    });

    // Strict pre-delete ordering: archive put + read-back + manifest put + manifest read-back MUST happen before the first DELETE.
    const firstDeleteIdx = timeline.indexOf("sql:delete");
    expect(firstDeleteIdx).toBeGreaterThan(-1);
    expect(timeline.slice(0, firstDeleteIdx)).toEqual([
      "r2:get:manifest",
      "r2:put:archive",
      "r2:get:archive",
      "r2:put:manifest",
      "r2:get:manifest",
    ]);

    // Independently decompress and verify every archived row and digest from R2.
    const manifestEntry = baseBucket.objects.get(cleaned?.archiveManifestKey ?? "");
    expect(manifestEntry).toBeDefined();
    const manifest = JSON.parse(new TextDecoder().decode(manifestEntry?.bytes));
    expect(manifest).toMatchObject({
      version: 1,
      format: "ndjson+gzip",
      source: "hollanderstores",
      day: runDay,
      runId,
      archiveKey: cleaned?.archiveKey,
      counts: { vehicles: 6, observations: 7, yards: 2, total: 15 },
    });

    const archiveEntry = baseBucket.objects.get(manifest.archiveKey);
    expect(archiveEntry).toBeDefined();
    const rawCompressed = archiveEntry?.bytes ?? new Uint8Array();
    expect(rawCompressed.byteLength).toBe(manifest.compressedBytes);
    expect(createHash("sha256").update(rawCompressed).digest("hex")).toBe(
      manifest.compressedSha256,
    );

    const decompressed = gunzipSync(Buffer.from(rawCompressed));
    expect(decompressed.byteLength).toBe(manifest.uncompressedBytes);
    expect(createHash("sha256").update(decompressed).digest("hex")).toBe(
      manifest.uncompressedSha256,
    );

    const lines = decompressed.toString("utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(15);

    const records = lines.map((line) => JSON.parse(line));
    const yards = records.filter((r) => r.table === "source_census_yard");
    const vehicles = records.filter((r) => r.table === "source_census_vehicle");
    const observations = records.filter((r) => r.table === "source_census_observation");

    expect(yards).toHaveLength(2);
    expect(vehicles).toHaveLength(6);
    expect(observations).toHaveLength(7);

    const vehicleWithArrival = vehicles.find((r) => r.row.vin === "VIN00000000000000");
    expect(vehicleWithArrival?.row.arrivalMs).toBe("1797449892906");
    expect(vehicleWithArrival?.row.data).toEqual({
      source: "hollanderstores",
      vin: "VIN00000000000000",
      locationCode: "yard-0",
    });
  });

  test("subsequent partial-batch ticks preserve the original complete pre-delete export without overwriting it", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
    const runDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-14");
    const runId = "cf-pyp-2026-12-14-multi-tick";
    const bucket = fakeBucket();

    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedCensusRun({
          source: "pyp",
          day: runDay,
          runId,
          vehicles: 7,
          observations: 5,
          yards: 3,
        });

        // Tick 1: exports all 15 rows, deletes only 4 batches (7 vehicles), leaving 5 observations + 3 yards.
        const tick1 = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
          archiveBucket: bucket,
          batchSize: 2,
          maxBatches: 4,
        });

        const putsAfterTick1 = [...bucket.putKeys];
        const manifestKey = stagingCleanupArchiveManifestKey(runDay, "pyp", runId);

        const manifestBytesAfterTick1 = new Uint8Array(
          bucket.objects.get(manifestKey)?.bytes ?? [],
        );

        const archiveKey = tick1.runsCleaned[0]?.archiveKey ?? "";
        const archiveBytesAfterTick1 = new Uint8Array(bucket.objects.get(archiveKey)?.bytes ?? []);

        // Tick 2: drains remaining 5 observations + 3 yards; MUST reuse original archive with ZERO new puts.
        const tick2 = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(bucket, day, source),
          archiveBucket: bucket,
          batchSize: 2,
          maxBatches: 20,
        });

        const putsAfterTick2 = [...bucket.putKeys];

        const manifestBytesAfterTick2 = new Uint8Array(
          bucket.objects.get(manifestKey)?.bytes ?? [],
        );

        const archiveBytesAfterTick2 = new Uint8Array(bucket.objects.get(archiveKey)?.bytes ?? []);
        const finalCounts = yield* countRunRows({ source: "pyp", day: runDay, runId });

        return {
          tick1,
          tick2,
          putsAfterTick1,
          putsAfterTick2,
          manifestBytesAfterTick1,
          manifestBytesAfterTick2,
          archiveBytesAfterTick1,
          archiveBytesAfterTick2,
          finalCounts,
        };
      }),
    );

    expect(outcome.tick1.runsCleaned[0]).toMatchObject({
      archiveStatus: "exported",
      complete: false,
      vehiclesDeleted: 7,
      observationsDeleted: 0,
      yardsDeleted: 0,
    });
    expect(outcome.tick2.runsCleaned[0]).toMatchObject({
      archiveStatus: "reused",
      complete: true,
      vehiclesDeleted: 0,
      observationsDeleted: 5,
      yardsDeleted: 3,
      archiveKey: outcome.tick1.runsCleaned[0]?.archiveKey,
    });

    // Zero new R2 writes on tick 2; archive and manifest remain byte-for-byte identical with all 15 original rows.
    expect(outcome.putsAfterTick1).toHaveLength(2);
    expect(outcome.putsAfterTick2).toEqual(outcome.putsAfterTick1);
    expect(
      Buffer.from(outcome.manifestBytesAfterTick2).equals(outcome.manifestBytesAfterTick1),
    ).toBe(true);
    expect(Buffer.from(outcome.archiveBytesAfterTick2).equals(outcome.archiveBytesAfterTick1)).toBe(
      true,
    );

    const manifest = JSON.parse(new TextDecoder().decode(outcome.manifestBytesAfterTick2));
    expect(manifest.counts).toEqual({ vehicles: 7, observations: 5, yards: 3, total: 15 });
    expect(outcome.finalCounts).toEqual({
      census: 1,
      parts: 1,
      vehicles: 0,
      observations: 0,
      yards: 0,
    });
  });

  test("fails closed with zero rows deleted on R2 upload error, read-back missing, SHA-256 corruption, decompressed count mismatch, or manifest read-back failure", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
    const runDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-18");

    const results = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const runScenario = (
          runId: string,
          buildBucket: (base: FakeBucketState) => HandoffBucket,
        ) =>
          Effect.gen(function* () {
            yield* sql`DELETE FROM inventory.source_census`;

            yield* seedCensusRun({
              source: "urgiis",
              day: runDay,
              runId,
              vehicles: 4,
              observations: 4,
              yards: 2,
            });

            const base = fakeBucket();
            const faultyBucket = buildBucket(base);

            const summary = yield* cleanupAbandonedStaging({
              currentDay,
              resumeDaysBySource: RESUME_DAYS,
              inspectCheckpoint: (day, source) => inspectProgressCheckpoint(base, day, source),
              archiveBucket: faultyBucket,
            });

            const remaining = yield* countRunRows({
              source: "urgiis",
              day: runDay,
              runId,
            });

            return { summary, remaining, base };
          });

        // 1. R2 upload throws an error
        const uploadFailure = yield* runScenario("urgiis-upload-fail", (base) => ({
          ...base,
          put: (key, value, options) =>
            key.startsWith(STAGING_CLEANUP_ARCHIVE_PREFIX)
              ? Effect.fail(new Error("R2 PUT 503"))
              : base.put(key, value, options),
        }));

        // 2. Archive read-back returns null (missing immediately after PUT)
        const readBackMissing = yield* runScenario("urgiis-readback-missing", (base) => ({
          ...base,
          get: (key) => (key.endsWith(".ndjson.gz") ? Effect.succeed(null) : base.get(key)),
        }));

        // 3. Archive read-back returns 1-bit corrupted bytes (SHA-256 mismatch)
        const shaMismatch = yield* runScenario("urgiis-sha-corrupt", (base) => ({
          ...base,
          get: (key) => {
            if (!key.endsWith(".ndjson.gz")) return base.get(key);

            return base.get(key).pipe(
              Effect.flatMap((obj) => {
                if (!obj?.arrayBuffer) return Effect.succeed(null);

                return obj.arrayBuffer().pipe(
                  Effect.map((buf) => {
                    const mutated = new Uint8Array(buf);
                    mutated[mutated.byteLength - 1] = (mutated[mutated.byteLength - 1] ?? 0) ^ 0xff;

                    return {
                      text: () => Effect.succeed(new TextDecoder().decode(mutated)),
                      arrayBuffer: () =>
                        Effect.succeed(
                          mutated.buffer.slice(
                            mutated.byteOffset,
                            mutated.byteOffset + mutated.byteLength,
                          ),
                        ),
                    };
                  }),
                );
              }),
            );
          },
        }));

        // 4. Existing manifest in R2 has tampered decompressed row counts (valid gzip + valid SHA-256, wrong counts)
        const countMismatch = yield* runScenario("urgiis-count-mismatch", (base) => {
          const singleLine = `${JSON.stringify({
            table: "source_census_yard",
            row: { source: "urgiis", day: runDay, runId: "urgiis-count-mismatch", code: "yard-0" },
          })}\n`;

          const rawUncompressed = Buffer.from(singleLine, "utf8");
          const compressed = new Uint8Array(gzipSync(rawUncompressed));
          const compressedSha256 = createHash("sha256").update(compressed).digest("hex");
          const uncompressedSha256 = createHash("sha256").update(rawUncompressed).digest("hex");

          const manifestKey = stagingCleanupArchiveManifestKey(
            runDay,
            "urgiis",
            "urgiis-count-mismatch",
          );

          const archiveKey = manifestKey.replace(
            /\/manifest\.json$/u,
            `/${compressedSha256}.ndjson.gz`,
          );

          const tamperedManifest = {
            version: 1,
            format: "ndjson+gzip",
            source: "urgiis",
            day: runDay,
            runId: "urgiis-count-mismatch",
            exportedAt: 1_700_000_000_000,
            archiveKey,
            counts: { vehicles: 4, observations: 4, yards: 2, total: 10 },
            compressedBytes: compressed.byteLength,
            compressedSha256,
            uncompressedBytes: rawUncompressed.byteLength,
            uncompressedSha256,
          };

          base.objects.set(archiveKey, { bytes: compressed, etag: "pre-1" });
          base.objects.set(manifestKey, {
            bytes: new TextEncoder().encode(JSON.stringify(tamperedManifest)),
            etag: "pre-2",
          });

          return base;
        });

        // 5. Existing valid archive in R2 covers fewer rows than remain in Postgres -> fail closed, never overwrite
        const underCoveringArchive = yield* runScenario("urgiis-undercover-archive", (base) => {
          const singleLine = `${JSON.stringify({
            table: "source_census_yard",
            row: {
              source: "urgiis",
              day: runDay,
              runId: "urgiis-undercover-archive",
              code: "yard-0",
            },
          })}\n`;

          const rawUncompressed = Buffer.from(singleLine, "utf8");
          const compressed = new Uint8Array(gzipSync(rawUncompressed));
          const compressedSha256 = createHash("sha256").update(compressed).digest("hex");
          const uncompressedSha256 = createHash("sha256").update(rawUncompressed).digest("hex");

          const manifestKey = stagingCleanupArchiveManifestKey(
            runDay,
            "urgiis",
            "urgiis-undercover-archive",
          );

          const archiveKey = manifestKey.replace(
            /\/manifest\.json$/u,
            `/${compressedSha256}.ndjson.gz`,
          );

          const smallerManifest = {
            version: 1,
            format: "ndjson+gzip",
            source: "urgiis",
            day: runDay,
            runId: "urgiis-undercover-archive",
            exportedAt: 1_700_000_000_000,
            archiveKey,
            counts: { vehicles: 0, observations: 0, yards: 1, total: 1 },
            compressedBytes: compressed.byteLength,
            compressedSha256,
            uncompressedBytes: rawUncompressed.byteLength,
            uncompressedSha256,
          };

          base.objects.set(archiveKey, { bytes: compressed, etag: "pre-1" });
          base.objects.set(manifestKey, {
            bytes: new TextEncoder().encode(JSON.stringify(smallerManifest)),
            etag: "pre-2",
          });

          return base;
        });

        // 6. Manifest read-back fails immediately after manifest PUT
        const manifestReadBackFail = yield* runScenario("urgiis-manifest-readback-fail", (base) => {
          let manifestGets = 0;

          return {
            ...base,
            get: (key) => {
              if (key.endsWith("/manifest.json")) {
                manifestGets += 1;

                // First get sees absent; second get (immediately after PUT) fails closed.
                if (manifestGets >= 2) {
                  return Effect.fail(new Error("R2 GET manifest 503"));
                }
              }

              return base.get(key);
            },
          };
        });

        return {
          uploadFailure,
          readBackMissing,
          shaMismatch,
          countMismatch,
          underCoveringArchive,
          manifestReadBackFail,
        };
      }),
    );

    expect(results.uploadFailure.summary.runsCleaned).toEqual([]);
    expect(results.uploadFailure.summary.runsSkipped).toEqual([
      expect.objectContaining({
        runId: "urgiis-upload-fail",
        reason: "archive_verification_failed",
      }),
    ]);
    expect(results.uploadFailure.remaining).toEqual({
      census: 1,
      parts: 1,
      vehicles: 4,
      observations: 4,
      yards: 2,
    });

    expect(results.readBackMissing.summary.runsCleaned).toEqual([]);
    expect(results.readBackMissing.summary.runsSkipped[0]?.reason).toBe(
      "archive_verification_failed",
    );
    expect(results.readBackMissing.remaining).toEqual({
      census: 1,
      parts: 1,
      vehicles: 4,
      observations: 4,
      yards: 2,
    });
    expect(
      results.readBackMissing.base.objects.has(
        stagingCleanupArchiveManifestKey(runDay, "urgiis", "urgiis-readback-missing"),
      ),
    ).toBe(false);

    expect(results.shaMismatch.summary.runsCleaned).toEqual([]);
    expect(results.shaMismatch.summary.runsSkipped[0]?.detail).toContain("SHA-256 mismatch");
    expect(results.shaMismatch.remaining).toEqual({
      census: 1,
      parts: 1,
      vehicles: 4,
      observations: 4,
      yards: 2,
    });
    expect(
      results.shaMismatch.base.objects.has(
        stagingCleanupArchiveManifestKey(runDay, "urgiis", "urgiis-sha-corrupt"),
      ),
    ).toBe(false);

    expect(results.countMismatch.summary.runsCleaned).toEqual([]);
    expect(results.countMismatch.summary.runsSkipped[0]?.reason).toBe(
      "archive_verification_failed",
    );
    expect(results.countMismatch.summary.runsSkipped[0]?.detail).toContain(
      "Decompressed row count mismatch",
    );
    expect(results.countMismatch.remaining).toEqual({
      census: 1,
      parts: 1,
      vehicles: 4,
      observations: 4,
      yards: 2,
    });

    expect(results.underCoveringArchive.summary.runsCleaned).toEqual([]);
    expect(results.underCoveringArchive.summary.runsSkipped[0]?.reason).toBe(
      "archive_verification_failed",
    );
    expect(results.underCoveringArchive.summary.runsSkipped[0]?.detail).toContain(
      "below remaining DB counts",
    );
    expect(results.underCoveringArchive.base.putKeys).toEqual([]);
    expect(results.underCoveringArchive.remaining).toEqual({
      census: 1,
      parts: 1,
      vehicles: 4,
      observations: 4,
      yards: 2,
    });

    expect(results.manifestReadBackFail.summary.runsCleaned).toEqual([]);
    expect(results.manifestReadBackFail.summary.runsSkipped[0]?.reason).toBe(
      "archive_verification_failed",
    );
    expect(results.manifestReadBackFail.remaining).toEqual({
      census: 1,
      parts: 1,
      vehicles: 4,
      observations: 4,
      yards: 2,
    });
  }, 15_000);

  test("preserves an earlier concurrent worker's committed archive via conditional manifest PUT without overwriting it", async () => {
    const currentDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
    const runDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-16");
    const runId = "cf-hollanderstores-2026-12-16-race";
    const manifestKey = stagingCleanupArchiveManifestKey(runDay, "hollanderstores", runId);

    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedCensusRun({
          source: "hollanderstores",
          day: runDay,
          runId,
          vehicles: 3,
          observations: 3,
          yards: 1,
        });

        // First, create a genuine complete archive from worker A in a separate bucket.
        const workerABucket = fakeBucket();

        const winnerSummary = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(workerABucket, day, source),
          archiveBucket: workerABucket,
          batchSize: 1,
          maxBatches: 1,
        });

        // Re-seed the single deleted row so worker B observes the full pre-delete state,
        // while its manifest PUT races against worker A's already-committed manifest.
        yield* seedCensusRun({
          source: "hollanderstores",
          day: runDay,
          runId: `${runId}-ignored-extra`,
          vehicles: 0,
          observations: 0,
          yards: 0,
        });

        const winnerManifestEntry = workerABucket.objects.get(manifestKey);
        const winnerArchiveKey = winnerSummary.runsCleaned[0]?.archiveKey ?? "";
        const winnerArchiveEntry = workerABucket.objects.get(winnerArchiveKey);

        if (!winnerManifestEntry || !winnerArchiveEntry) {
          throw new Error("Expected worker A archive and manifest");
        }

        // Simulate worker B seeing manifest absent on initial read, then worker A committing
        // before worker B issues its conditional manifest PUT.
        const sharedBucket = fakeBucket();
        let injectedWinner = false;

        const racingBucket: HandoffBucket = {
          ...sharedBucket,
          put: (key, value, options) => {
            if (key === manifestKey && !injectedWinner) {
              injectedWinner = true;
              sharedBucket.objects.set(winnerArchiveKey, winnerArchiveEntry);
              sharedBucket.objects.set(manifestKey, winnerManifestEntry);
            }

            return sharedBucket.put(key, value, options);
          },
          get: (key) => sharedBucket.get(key),
        };

        const workerBSummary = yield* cleanupAbandonedStaging({
          currentDay,
          resumeDaysBySource: RESUME_DAYS,
          inspectCheckpoint: (day, source) => inspectProgressCheckpoint(sharedBucket, day, source),
          archiveBucket: racingBucket,
          batchSize: 5,
          maxBatches: 10,
        });

        const finalManifestBytes = sharedBucket.objects.get(manifestKey)?.bytes ?? new Uint8Array();

        const remaining = yield* countRunRows({
          source: "hollanderstores",
          day: runDay,
          runId,
        });

        return {
          winnerManifestBytes: winnerManifestEntry.bytes,
          winnerArchiveKey,
          finalManifestBytes,
          workerBSummary,
          remaining,
        };
      }),
    );

    expect(Buffer.from(outcome.finalManifestBytes).equals(outcome.winnerManifestBytes)).toBe(true);
    expect(outcome.workerBSummary.runsCleaned[0]).toMatchObject({
      runId,
      archiveStatus: "reused",
      archiveKey: outcome.winnerArchiveKey,
      complete: true,
    });
    expect(outcome.remaining).toEqual({
      census: 1,
      parts: 1,
      vehicles: 0,
      observations: 0,
      yards: 0,
    });
  });
});
