import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Clock, Duration, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { IngestionDay } from "./contracts.ts";
import type { HandoffBucket, ProgressCheckpointInspection } from "./handoff-store.ts";
import { ensureStagingRunArchived } from "./staging-cleanup-archive.ts";

/**
 * Minimum age in whole UTC days before an unsealed `inventory.source_census`
 * run's staging rows may be cleaned up. Strictly greater than `RESUME_DAYS`
 * (`urgiis: 2` is the longest multi-day carryover window) so resumed runs on
 * day 2 or day 3 are never eligible.
 */
export const ABANDONED_STAGING_MIN_AGE_DAYS = 4;

/** Rows removed per single auto-commit `ctid` batch delete. */
const DEFAULT_BATCH_SIZE = 500;

/** Maximum non-empty delete batches executed in a single bounded sweep. */
const DEFAULT_MAX_BATCHES = 10;

/** Maximum abandoned runs cleaned in a single bounded sweep. */
const DEFAULT_MAX_RUNS = 5;

/** Minimum remaining time before the hard pass timeout to run cron cleanup. */
const CLEANUP_PASS_MARGIN_MS = 60_000;

/** Soft deadline for a single bounded cron staging cleanup sweep. */
const STAGING_CLEANUP_TIMEOUT_MS = 30_000;

/**
 * Returns the effective minimum age in whole UTC days, guaranteeing the cutoff
 * stays strictly above every configured `RESUME_DAYS` window.
 */
export function effectiveMinAgeDays(
  minAgeDays: number,
  resumeDaysBySource?: Readonly<Partial<Record<IngestionSource, number>>>,
): number {
  let maxResumeDays = 0;

  if (resumeDaysBySource) {
    for (const days of Object.values(resumeDaysBySource)) {
      if (days !== undefined && days > maxResumeDays) {
        maxResumeDays = Math.floor(days);
      }
    }
  }

  return Math.max(Math.floor(minAgeDays), maxResumeDays + 2);
}

export function shouldRunStagingCleanup(params: {
  readonly nowMs: number;
  readonly passStartedAtMs: number;
  readonly hardPassTimeoutMs: number;
  readonly marginMs?: number;
}): boolean {
  const marginMs = params.marginMs ?? CLEANUP_PASS_MARGIN_MS;

  return params.nowMs - params.passStartedAtMs < params.hardPassTimeoutMs - marginMs;
}

const AbandonedRunCandidate = Schema.Struct({
  source: Schema.NonEmptyString,
  day: IngestionDay,
  runId: Schema.NonEmptyString,
});

type AbandonedRunCandidate = typeof AbandonedRunCandidate.Type;

const DeletedCountRow = Schema.Struct({
  n: Schema.Int,
});

interface CleanedStagingRun {
  readonly source: string;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly vehiclesDeleted: number;
  readonly observationsDeleted: number;
  readonly yardsDeleted: number;
  readonly batches: number;
  readonly complete: boolean;
  readonly archiveKey: string;
  readonly archiveManifestKey: string;
  readonly archiveSha256: string;
  readonly archiveStatus: "exported" | "reused";
}

interface SkippedStagingRun {
  readonly source: string;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly reason: "live_checkpoint" | "checkpoint_unreadable" | "archive_verification_failed";
  readonly detail?: string;
}

interface StagingCleanupSummary {
  readonly currentDay: typeof IngestionDay.Type;
  readonly minAgeDays: number;
  readonly runsCleaned: readonly CleanedStagingRun[];
  readonly runsSkipped: readonly SkippedStagingRun[];
  readonly totalVehiclesDeleted: number;
  readonly totalObservationsDeleted: number;
  readonly totalYardsDeleted: number;
  readonly totalBatches: number;
  readonly budgetExhausted: boolean;
}

const listAbandonedStagingCandidates = Effect.fnUntraced(function* (params: {
  readonly currentDay: typeof IngestionDay.Type;
  readonly minAgeDays: number;
  readonly limit: number;
}) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT
    c.source,
    to_char(c.day, 'YYYY-MM-DD') AS day,
    c.run_id AS "runId"
  FROM inventory.source_census AS c
  WHERE c.receipt IS NULL
    AND c.day < (${params.currentDay}::date - ${params.minAgeDays}::integer)
    AND NOT EXISTS (
      SELECT 1
      FROM inventory.ingestion_source_day AS d
      WHERE d.last_run_id = c.run_id
        AND d.day >= (${params.currentDay}::date - ${params.minAgeDays}::integer)
    )
    AND (
      EXISTS (
        SELECT 1
        FROM inventory.source_census_vehicle AS v
        WHERE v.source = c.source AND v.day = c.day AND v.run_id = c.run_id
      )
      OR EXISTS (
        SELECT 1
        FROM inventory.source_census_observation AS o
        WHERE o.source = c.source AND o.day = c.day AND o.run_id = c.run_id
      )
      OR EXISTS (
        SELECT 1
        FROM inventory.source_census_yard AS y
        WHERE y.source = c.source AND y.day = c.day AND y.run_id = c.run_id
      )
    )
  ORDER BY c.day ASC, c.source ASC, c.run_id ASC
  LIMIT ${params.limit}`;

  return yield* Schema.decodeUnknownEffect(Schema.Array(AbandonedRunCandidate))(rows);
});

interface BatchDeleteParams {
  readonly run: AbandonedRunCandidate;
  readonly currentDay: typeof IngestionDay.Type;
  readonly minAgeDays: number;
  readonly batchSize: number;
}

const deleteVehicleBatch = Effect.fnUntraced(function* ({
  run,
  currentDay,
  minAgeDays,
  batchSize,
}: BatchDeleteParams) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`WITH batch AS (
    SELECT t.ctid
    FROM inventory.source_census_vehicle AS t
    WHERE t.source = ${run.source}
      AND t.day = ${run.day}::date
      AND t.run_id = ${run.runId}
      AND EXISTS (
        SELECT 1
        FROM inventory.source_census AS c
        WHERE c.source = ${run.source}
          AND c.day = ${run.day}::date
          AND c.run_id = ${run.runId}
          AND c.receipt IS NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM inventory.ingestion_source_day AS d
        WHERE d.last_run_id = ${run.runId}
          AND d.day >= (${currentDay}::date - ${minAgeDays}::integer)
      )
    LIMIT ${batchSize}
  ),
  deleted AS (
    DELETE FROM inventory.source_census_vehicle AS t
    USING batch
    WHERE t.ctid = batch.ctid
    RETURNING 1
  )
  SELECT count(*)::integer AS n FROM deleted`;

  const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(DeletedCountRow))(rows);

  return decoded[0]?.n ?? 0;
});

const deleteObservationBatch = Effect.fnUntraced(function* ({
  run,
  currentDay,
  minAgeDays,
  batchSize,
}: BatchDeleteParams) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`WITH batch AS (
    SELECT t.ctid
    FROM inventory.source_census_observation AS t
    WHERE t.source = ${run.source}
      AND t.day = ${run.day}::date
      AND t.run_id = ${run.runId}
      AND EXISTS (
        SELECT 1
        FROM inventory.source_census AS c
        WHERE c.source = ${run.source}
          AND c.day = ${run.day}::date
          AND c.run_id = ${run.runId}
          AND c.receipt IS NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM inventory.ingestion_source_day AS d
        WHERE d.last_run_id = ${run.runId}
          AND d.day >= (${currentDay}::date - ${minAgeDays}::integer)
      )
    LIMIT ${batchSize}
  ),
  deleted AS (
    DELETE FROM inventory.source_census_observation AS t
    USING batch
    WHERE t.ctid = batch.ctid
    RETURNING 1
  )
  SELECT count(*)::integer AS n FROM deleted`;

  const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(DeletedCountRow))(rows);

  return decoded[0]?.n ?? 0;
});

const deleteYardBatch = Effect.fnUntraced(function* ({
  run,
  currentDay,
  minAgeDays,
  batchSize,
}: BatchDeleteParams) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`WITH batch AS (
    SELECT t.ctid
    FROM inventory.source_census_yard AS t
    WHERE t.source = ${run.source}
      AND t.day = ${run.day}::date
      AND t.run_id = ${run.runId}
      AND EXISTS (
        SELECT 1
        FROM inventory.source_census AS c
        WHERE c.source = ${run.source}
          AND c.day = ${run.day}::date
          AND c.run_id = ${run.runId}
          AND c.receipt IS NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM inventory.ingestion_source_day AS d
        WHERE d.last_run_id = ${run.runId}
          AND d.day >= (${currentDay}::date - ${minAgeDays}::integer)
      )
    LIMIT ${batchSize}
  ),
  deleted AS (
    DELETE FROM inventory.source_census_yard AS t
    USING batch
    WHERE t.ctid = batch.ctid
    RETURNING 1
  )
  SELECT count(*)::integer AS n FROM deleted`;

  const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(DeletedCountRow))(rows);

  return decoded[0]?.n ?? 0;
});

/**
 * Cleans up staged vehicles, observations, and yards belonging to abandoned,
 * unsealed `inventory.source_census` runs strictly older than 4 days while
 * keeping `inventory.source_census` (and `source_census_part`) intact as
 * history. Each delete runs as a small auto-commit `ctid` batch outside any
 * publish transaction or advisory lock.
 */
export const cleanupAbandonedStaging = Effect.fnUntraced(function* (params: {
  readonly currentDay: typeof IngestionDay.Type;
  readonly resumeDaysBySource?: Readonly<Partial<Record<IngestionSource, number>>>;
  readonly inspectCheckpoint: (
    day: typeof IngestionDay.Type,
    source: string,
  ) => Effect.Effect<ProgressCheckpointInspection>;
  readonly archiveBucket: HandoffBucket;
  readonly minAgeDays?: number;
  readonly batchSize?: number;
  readonly maxBatches?: number;
  readonly maxRuns?: number;
  readonly deadlineMs?: number;
}) {
  const minAge = effectiveMinAgeDays(
    params.minAgeDays ?? ABANDONED_STAGING_MIN_AGE_DAYS,
    params.resumeDaysBySource,
  );

  const batchSize = Math.max(1, Math.floor(params.batchSize ?? DEFAULT_BATCH_SIZE));
  const maxBatches = Math.max(1, Math.floor(params.maxBatches ?? DEFAULT_MAX_BATCHES));
  const maxRuns = Math.max(1, Math.floor(params.maxRuns ?? DEFAULT_MAX_RUNS));
  const candidateLimit = Math.max(maxRuns, Math.min(maxRuns * 4, 100));

  const candidates = yield* listAbandonedStagingCandidates({
    currentDay: params.currentDay,
    minAgeDays: minAge,
    limit: candidateLimit,
  });

  const checkpointCache = new Map<string, ProgressCheckpointInspection>();
  const runsCleaned: CleanedStagingRun[] = [];
  const runsSkipped: SkippedStagingRun[] = [];
  let totalVehiclesDeleted = 0;
  let totalObservationsDeleted = 0;
  let totalYardsDeleted = 0;
  let totalBatches = 0;
  let budgetExhausted = false;

  const isBudgetExhausted = Effect.gen(function* () {
    if (totalBatches >= maxBatches) return true;

    if (params.deadlineMs === undefined) return false;

    const nowMs = yield* Clock.currentTimeMillis;

    return nowMs >= params.deadlineMs;
  });

  for (const candidate of candidates) {
    if (runsCleaned.length >= maxRuns || (yield* isBudgetExhausted)) {
      budgetExhausted = true;
      break;
    }

    const cacheKey = `${candidate.day}:${candidate.source}`;
    let inspection = checkpointCache.get(cacheKey);

    if (inspection === undefined) {
      inspection = yield* params.inspectCheckpoint(candidate.day, candidate.source);
      checkpointCache.set(cacheKey, inspection);
    }

    if (inspection.status === "unreadable") {
      runsSkipped.push({
        source: candidate.source,
        day: candidate.day,
        runId: candidate.runId,
        reason: "checkpoint_unreadable",
        detail: inspection.reason,
      });

      yield* Effect.logWarning(
        "Skipped abandoned census staging cleanup because R2 checkpoint could not be read",
        {
          source: candidate.source,
          day: candidate.day,
          runId: candidate.runId,
          reason: inspection.reason,
        },
      );

      continue;
    }

    if (inspection.status === "present" && inspection.pendingPublishRunId === candidate.runId) {
      runsSkipped.push({
        source: candidate.source,
        day: candidate.day,
        runId: candidate.runId,
        reason: "live_checkpoint",
      });

      continue;
    }

    const archive = yield* ensureStagingRunArchived(
      params.archiveBucket,
      candidate,
      params.deadlineMs,
    );

    if (archive.status === "deadline_exceeded") {
      budgetExhausted = true;
      break;
    }

    if (archive.status === "ineligible") continue;

    if (archive.status === "failed") {
      runsSkipped.push({
        ...candidate,
        reason: "archive_verification_failed",
        detail: archive.reason,
      });
      yield* Effect.logWarning("Skipped staging cleanup: R2 archive verification failed", {
        ...candidate,
        reason: archive.reason,
      });

      continue;
    }

    let vehiclesDeleted = 0;
    let observationsDeleted = 0;
    let yardsDeleted = 0;
    let runBatches = 0;
    let runComplete = true;

    const drainTable = (
      deleteOneBatch: (
        batchParams: BatchDeleteParams,
      ) => Effect.Effect<number, unknown, SqlClient.SqlClient>,
      onDeleted: (count: number) => void,
    ) =>
      Effect.gen(function* () {
        while (true) {
          if (yield* isBudgetExhausted) {
            runComplete = false;
            budgetExhausted = true;

            return;
          }

          const deleted = yield* deleteOneBatch({
            run: candidate,
            currentDay: params.currentDay,
            minAgeDays: minAge,
            batchSize,
          });

          if (deleted > 0) {
            onDeleted(deleted);
            runBatches += 1;
            totalBatches += 1;
          }

          if (deleted < batchSize) return;
        }
      });

    yield* drainTable(deleteVehicleBatch, (count) => {
      vehiclesDeleted += count;
      totalVehiclesDeleted += count;
    });

    if (runComplete) {
      yield* drainTable(deleteObservationBatch, (count) => {
        observationsDeleted += count;
        totalObservationsDeleted += count;
      });
    }

    if (runComplete) {
      yield* drainTable(deleteYardBatch, (count) => {
        yardsDeleted += count;
        totalYardsDeleted += count;
      });
    }

    if (vehiclesDeleted > 0 || observationsDeleted > 0 || yardsDeleted > 0) {
      const cleaned: CleanedStagingRun = {
        ...candidate,
        vehiclesDeleted,
        observationsDeleted,
        yardsDeleted,
        batches: runBatches,
        complete: runComplete,
        ...archive.meta,
      };

      runsCleaned.push(cleaned);

      yield* Effect.logInfo("Cleaned abandoned unsealed census staging rows for run", cleaned);
    }
  }

  const summary: StagingCleanupSummary = {
    currentDay: params.currentDay,
    minAgeDays: minAge,
    runsCleaned,
    runsSkipped,
    totalVehiclesDeleted,
    totalObservationsDeleted,
    totalYardsDeleted,
    totalBatches,
    budgetExhausted,
  };

  if (runsCleaned.length > 0 || runsSkipped.length > 0) {
    yield* Effect.logInfo("Completed abandoned census staging cleanup sweep", {
      currentDay: summary.currentDay,
      minAgeDays: summary.minAgeDays,
      runsCleaned: summary.runsCleaned.length,
      runsSkipped: summary.runsSkipped.length,
      totalVehiclesDeleted: summary.totalVehiclesDeleted,
      totalObservationsDeleted: summary.totalObservationsDeleted,
      totalYardsDeleted: summary.totalYardsDeleted,
      totalBatches: summary.totalBatches,
      budgetExhausted: summary.budgetExhausted,
    });
  }

  return summary;
});

/**
 * Bounded, fail-safe wrapper intended to run after `runDuePass` in the
 * `DailyIngestion` cron handler. Skips when the pass is near its hard timeout
 * and swallows cleanup errors or timeouts with warning logs so staging cleanup
 * never blocks or fails crawls.
 */
export const runCronStagingCleanup = Effect.fnUntraced(function* (params: {
  readonly currentDay: typeof IngestionDay.Type;
  readonly passStartedAtMs: number;
  readonly hardPassTimeoutMs: number;
  readonly resumeDaysBySource?: Readonly<Partial<Record<IngestionSource, number>>>;
  readonly inspectCheckpoint: (
    day: typeof IngestionDay.Type,
    source: string,
  ) => Effect.Effect<ProgressCheckpointInspection>;
  readonly archiveBucket: HandoffBucket;
  readonly timeoutMs?: number;
  readonly batchSize?: number;
  readonly maxBatches?: number;
  readonly maxRuns?: number;
}) {
  const nowMs = yield* Clock.currentTimeMillis;

  if (
    !shouldRunStagingCleanup({
      nowMs,
      passStartedAtMs: params.passStartedAtMs,
      hardPassTimeoutMs: params.hardPassTimeoutMs,
    })
  ) {
    return null;
  }

  const timeoutMs = params.timeoutMs ?? STAGING_CLEANUP_TIMEOUT_MS;

  return yield* cleanupAbandonedStaging({
    currentDay: params.currentDay,
    inspectCheckpoint: params.inspectCheckpoint,
    archiveBucket: params.archiveBucket,
    deadlineMs: nowMs + timeoutMs,
    ...(params.resumeDaysBySource !== undefined
      ? { resumeDaysBySource: params.resumeDaysBySource }
      : undefined),
    ...(params.batchSize !== undefined ? { batchSize: params.batchSize } : undefined),
    ...(params.maxBatches !== undefined ? { maxBatches: params.maxBatches } : undefined),
    ...(params.maxRuns !== undefined ? { maxRuns: params.maxRuns } : undefined),
  }).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs + 5_000)),
    Effect.flatMap((timed) => {
      if (Option.isSome(timed)) return Effect.succeed(timed.value);

      return Effect.logWarning("Abandoned census staging cleanup timed out", {
        day: params.currentDay,
        timeoutMs,
      }).pipe(Effect.as(null));
    }),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Abandoned census staging cleanup failed", {
            day: params.currentDay,
            cause: Cause.pretty(cause).slice(0, 500),
          }).pipe(Effect.as(null)),
    ),
  );
});
