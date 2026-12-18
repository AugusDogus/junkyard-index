import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { IngestionDay, IngestionSourceDay } from "./contracts.ts";
import {
  CHECKPOINT_COOLDOWN_SQL_RE,
  CHECKPOINT_RESUME_DELAY_MS,
  CHECKPOINT_RESUME_ERROR,
  isCheckpointResumeError,
  MAX_ATTEMPTS_PER_DAY,
  MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
  RETRY_DELAY_MS,
} from "./schedule.ts";

export const listSourceDays = Effect.fnUntraced(function* (day: typeof IngestionDay.Type) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT
    source,
    to_char(day, 'YYYY-MM-DD') AS day,
    attempts,
    failed_attempts AS "failedAttempts",
    published,
    validation_rejected AS "validationRejected",
    last_started_at::float8 AS "lastStartedAt",
    last_completed_at::float8 AS "lastCompletedAt",
    last_run_id AS "lastRunId",
    last_error AS "lastError"
    FROM inventory.ingestion_source_day
    WHERE day = ${day}::date
    ORDER BY source`;

  return yield* Schema.decodeUnknownEffect(Schema.Array(IngestionSourceDay))(rows);
});

export const isSourcePublishedForDay = Effect.fnUntraced(function* (
  source: IngestionSource,
  day: typeof IngestionDay.Type,
) {
  const sql = yield* SqlClient.SqlClient;

  const rows =
    yield* sql`SELECT 1 FROM inventory.source_census WHERE source=${source} AND day=${day}::date AND receipt IS NOT NULL LIMIT 1`;

  return rows.length > 0;
});

export const recordAttemptStart = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly startedAt: number;
}) {
  const sql = yield* SqlClient.SqlClient;

  // The pass list is a snapshot. Only the winning claim may dispatch a chunk.
  const rows = yield* sql`WITH prior AS (
      SELECT last_error FROM inventory.ingestion_source_day
      WHERE source = ${params.source} AND day = ${params.day}::date
    ),
    claimed AS (
      INSERT INTO inventory.ingestion_source_day AS d(source, day, attempts, published, validation_rejected, last_started_at, last_run_id)
      VALUES(${params.source}, ${params.day}::date, 1, false, false, ${params.startedAt}, ${params.runId})
      ON CONFLICT(source, day) DO UPDATE SET
        attempts = d.attempts + 1,
        last_completed_at = NULL, last_error = NULL,
        last_started_at = ${params.startedAt},
        last_run_id = ${params.runId}
      WHERE NOT d.published AND NOT d.validation_rejected
        AND d.last_completed_at IS NOT NULL
        AND (
          (d.last_error = ${CHECKPOINT_RESUME_ERROR}
            AND d.attempts < ${MAX_CHECKPOINT_ATTEMPTS_PER_DAY}
            AND greatest(d.last_started_at, d.last_completed_at) <= ${params.startedAt - CHECKPOINT_RESUME_DELAY_MS})
          OR
          (d.last_error ~ ${CHECKPOINT_COOLDOWN_SQL_RE}
            AND d.attempts < ${MAX_CHECKPOINT_ATTEMPTS_PER_DAY}
            AND greatest(d.last_started_at, d.last_completed_at)
              + greatest(${CHECKPOINT_RESUME_DELAY_MS}::bigint, substring(d.last_error FROM '([0-9]+)')::bigint) <= ${params.startedAt})
          OR
          (coalesce(d.last_error, '') <> ${CHECKPOINT_RESUME_ERROR}
            AND coalesce(d.last_error, '') !~ ${CHECKPOINT_COOLDOWN_SQL_RE}
            AND d.failed_attempts < ${MAX_ATTEMPTS_PER_DAY}
            AND d.attempts < ${MAX_CHECKPOINT_ATTEMPTS_PER_DAY}
            AND greatest(d.last_started_at, d.last_completed_at) <= ${params.startedAt - RETRY_DELAY_MS})
        )
      RETURNING attempts, failed_attempts AS "failedAttempts"
    )
    SELECT
      claimed.attempts,
      claimed."failedAttempts",
      (SELECT last_error FROM prior) AS "previousError"
    FROM claimed`;

  const decoded = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        attempts: Schema.Number,
        failedAttempts: Schema.Number,
        previousError: Schema.NullOr(Schema.String),
      }),
    ),
  )(rows);

  return decoded[0] ?? null;
});

export const recordAttemptPublished = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly completedAt: number;
}) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE inventory.ingestion_source_day
    SET published = true, validation_rejected = false, last_completed_at = ${params.completedAt}, last_error = NULL
    WHERE source = ${params.source} AND day = ${params.day}::date AND last_run_id = ${params.runId} AND last_completed_at IS NULL`;
});

export const syncDayPublished = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly completedAt: number;
}) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO inventory.ingestion_source_day(source, day, attempts, published, validation_rejected, last_started_at, last_completed_at, last_error)
    VALUES(${params.source}, ${params.day}::date, 1, true, false, ${params.completedAt}, ${params.completedAt}, NULL)
    ON CONFLICT(source, day) DO UPDATE SET
      published = true,
      validation_rejected = false,
      last_completed_at = COALESCE(inventory.ingestion_source_day.last_completed_at, ${params.completedAt}),
      last_error = NULL`;
});

export const recordAttemptStop = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly completedAt: number | null;
  readonly validationRejected: boolean;
  readonly error: string;
}) {
  const sql = yield* SqlClient.SqlClient;

  const failedAttemptDelta =
    params.completedAt !== null && !isCheckpointResumeError(params.error) ? 1 : 0;

  const rows = yield* sql`UPDATE inventory.ingestion_source_day
    SET validation_rejected = ${params.validationRejected},
      failed_attempts = failed_attempts + ${failedAttemptDelta},
      last_completed_at = ${params.completedAt},
      last_error = ${params.error.slice(0, 1000)}
    WHERE source = ${params.source} AND day = ${params.day}::date AND last_run_id = ${params.runId} AND last_completed_at IS NULL
    RETURNING failed_attempts AS "failedAttempts", attempts`;

  const decoded = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ failedAttempts: Schema.Number, attempts: Schema.Number })),
  )(rows);

  return decoded[0] ?? null;
});

export const listKnownSourceYards = Effect.fnUntraced(function* (source: IngestionSource) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ code: Schema.NonEmptyString })),
  )(
    yield* sql`SELECT code FROM (
      SELECT code FROM inventory.yard WHERE source = ${source}
      UNION SELECT code FROM inventory.source_census_published_yard WHERE source = ${source}
      UNION SELECT y->>'code' FROM inventory.source_census_baseline b,
        LATERAL jsonb_array_elements(b.yard_counts) y WHERE b.source = ${source}
    ) known ORDER BY code COLLATE "C"`,
  );

  return rows.map((r) => r.code);
});
