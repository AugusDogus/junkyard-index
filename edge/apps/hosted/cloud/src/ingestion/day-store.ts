import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Option, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { IngestionDay, IngestionSourceDay } from "./contracts.ts";
import {
  canClaimSharedOriginGroup,
  countsAsExternalFailure,
  hasSavedCheckpointError,
  MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
  RETRY_DELAY_MS,
  retryDelayMsForDay,
  sharedOriginGroup,
  sharedOriginGroupSources,
  STALE_IN_FLIGHT_TAKEOVER_MS,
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

const decodeIngestionSource = Schema.decodeUnknownOption(IngestionSource);

const SourceLastPublishedRow = Schema.Struct({
  source: Schema.String,
  lastPublishedAt: Schema.Number,
});

export const listSourceLastPublishedAt = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT
    source,
    MAX(committed_at)::float8 AS "lastPublishedAt"
    FROM inventory.crawl_publication
    WHERE committed_at IS NOT NULL
    GROUP BY source`;

  const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(SourceLastPublishedRow))(rows);
  const bySource = new Map<IngestionSource, number>();

  for (const row of decoded) {
    const parsed = decodeIngestionSource(row.source);

    if (Option.isSome(parsed)) bySource.set(parsed.value, row.lastPublishedAt);
  }

  return bySource;
});

const PriorSourceDayRow = Schema.Struct({
  source: Schema.String,
  dayText: IngestionDay,
  published: Schema.Boolean,
  validationRejected: Schema.Boolean,
  lastError: Schema.NullOr(Schema.String),
});

export const listResumableSources = Effect.fnUntraced(function* (
  day: typeof IngestionDay.Type,
  resumeDaysBySource: Readonly<Partial<Record<IngestionSource, number>>>,
) {
  const resumeWindowBySource = new Map<IngestionSource, number>();

  for (const [rawSource, rawDays] of Object.entries(resumeDaysBySource)) {
    const parsed = decodeIngestionSource(rawSource);

    if (Option.isSome(parsed) && rawDays !== undefined && rawDays > 0) {
      resumeWindowBySource.set(parsed.value, Math.floor(rawDays));
    }
  }

  const resumable = new Set<IngestionSource>();

  if (resumeWindowBySource.size === 0) return resumable;

  const sources = [...resumeWindowBySource.keys()];
  const maxResumeDays = Math.max(...resumeWindowBySource.values());
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT DISTINCT ON (source)
    source,
    to_char(day, 'YYYY-MM-DD') AS "dayText",
    published,
    validation_rejected AS "validationRejected",
    last_error AS "lastError"
    FROM inventory.ingestion_source_day
    WHERE source IN ${sql.in(sources)}
      AND day < ${day}::date
      AND day >= (${day}::date - ${maxResumeDays}::integer)
    ORDER BY source, day DESC`;

  const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(PriorSourceDayRow))(rows);
  const dayMs = Date.parse(day);

  for (const row of decoded) {
    const parsed = decodeIngestionSource(row.source);

    if (Option.isNone(parsed)) continue;

    const maxDays = resumeWindowBySource.get(parsed.value);

    if (maxDays === undefined) continue;

    const ageDays = Math.round((dayMs - Date.parse(row.dayText)) / 86_400_000);

    if (ageDays < 1 || ageDays > maxDays) continue;

    if (!row.published && !row.validationRejected && hasSavedCheckpointError(row.lastError)) {
      resumable.add(parsed.value);
    }
  }

  return resumable;
});

/** The latest census run published for the source and day, or null. */
export const publishedRunForDay = Effect.fnUntraced(function* (
  source: IngestionSource,
  day: typeof IngestionDay.Type,
) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ runId: Schema.NonEmptyString })),
  )(
    yield* sql`SELECT run_id AS "runId"
      FROM inventory.source_census
      WHERE source=${source} AND day=${day}::date AND receipt IS NOT NULL
      ORDER BY (receipt->>'committedAt')::bigint DESC, run_id DESC
      LIMIT 1`,
  );

  return rows[0]?.runId ?? null;
});

const ClaimAttemptRowSchema = Schema.Array(
  Schema.Struct({
    attempts: Schema.Number,
    failedAttempts: Schema.Number,
    previousError: Schema.NullOr(Schema.String),
  }),
);

export type AutonomousPublishClaim =
  | { readonly kind: "single"; readonly isRetry: boolean }
  | { readonly kind: "tenant"; readonly isRetry: boolean };

const claimAttemptRow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  params: {
    readonly source: IngestionSource;
    readonly day: typeof IngestionDay.Type;
    readonly runId: string;
    readonly startedAt: number;
  },
  allowRepublish: boolean,
  autonomousClaim?: AutonomousPublishClaim,
  requirePublished = false,
) {
  const allowSameRunRetry = autonomousClaim?.isRetry === true;
  const allowSiblingTenant = autonomousClaim?.kind === "tenant";
  const allowAutonomousRepublish = autonomousClaim !== undefined && allowRepublish;

  const existingRows = yield* sql`SELECT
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
    WHERE source = ${params.source} AND day = ${params.day}::date
    FOR UPDATE`;

  const decodedExisting = yield* Schema.decodeUnknownEffect(Schema.Array(IngestionSourceDay))(
    existingRows,
  );

  const existing = decodedExisting[0];

  if (requirePublished) {
    if (!existing || !existing.published) return null;

    // Scoped single-yard republishes must never create a row on an untouched day
    // or claim an unpublished row (which would cancel the full daily crawl).
    const rows = yield* sql`WITH prior AS (
        SELECT last_error FROM inventory.ingestion_source_day
        WHERE source = ${params.source} AND day = ${params.day}::date
      ),
      claimed AS (
        UPDATE inventory.ingestion_source_day AS d
        SET
          attempts = d.attempts + 1,
          validation_rejected = false,
          last_completed_at = NULL,
          last_error = NULL,
          last_started_at = ${params.startedAt},
          last_run_id = ${params.runId}
        WHERE d.source = ${params.source}
          AND d.day = ${params.day}::date
          AND d.published = true
          AND d.attempts < ${MAX_CHECKPOINT_ATTEMPTS_PER_DAY}
          AND (
            d.last_completed_at IS NOT NULL
            OR (
              d.last_completed_at IS NULL
              AND d.last_error IS NULL
              AND d.last_started_at IS NOT NULL
              AND d.last_started_at <= ${params.startedAt - STALE_IN_FLIGHT_TAKEOVER_MS}
            )
          )
        RETURNING attempts, failed_attempts AS "failedAttempts"
      )
      SELECT
        claimed.attempts,
        claimed."failedAttempts",
        (SELECT last_error FROM prior) AS "previousError"
      FROM claimed`;

    const decoded = yield* Schema.decodeUnknownEffect(ClaimAttemptRowSchema)(rows);

    return decoded[0] ?? null;
  }

  const requiredRetryDelayMs = existing ? retryDelayMsForDay(existing) : RETRY_DELAY_MS;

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
        validation_rejected = CASE
          WHEN ${allowRepublish}
            OR (${allowSiblingTenant} AND d.last_run_id LIKE 'auto-%' AND d.last_run_id <> ${params.runId})
            THEN false
          ELSE d.validation_rejected
        END,
        last_completed_at = NULL, last_error = NULL,
        last_started_at = ${params.startedAt},
        last_run_id = ${params.runId}
      WHERE (
          ${allowSameRunRetry}
          AND d.last_run_id = ${params.runId}
          AND NOT d.validation_rejected
          AND (${allowRepublish} OR NOT d.published)
        )
        OR (
          ${allowSiblingTenant}
          AND d.last_run_id LIKE 'auto-%'
          AND d.last_run_id <> ${params.runId}
        )
        OR (
          ${allowAutonomousRepublish}
          AND d.last_completed_at IS NOT NULL
          AND d.last_run_id LIKE 'auto-%'
        )
        OR (
          d.last_completed_at IS NOT NULL
          AND d.attempts < ${MAX_CHECKPOINT_ATTEMPTS_PER_DAY}
          AND (
            ${allowRepublish}
            OR (
              NOT d.published AND NOT d.validation_rejected
              AND greatest(d.last_started_at, d.last_completed_at) + ${requiredRetryDelayMs}::bigint <= ${params.startedAt}
            )
          )
        )
        OR (
          d.last_completed_at IS NULL
          AND d.last_error IS NULL
          AND d.last_started_at IS NOT NULL
          AND d.last_started_at <= ${params.startedAt - STALE_IN_FLIGHT_TAKEOVER_MS}
          AND d.attempts < ${MAX_CHECKPOINT_ATTEMPTS_PER_DAY}
          AND (
            ${allowRepublish}
            OR (NOT d.published AND NOT d.validation_rejected)
          )
        )
      RETURNING attempts, failed_attempts AS "failedAttempts"
    )
    SELECT
      claimed.attempts,
      claimed."failedAttempts",
      (SELECT last_error FROM prior) AS "previousError"
    FROM claimed`;

  const decoded = yield* Schema.decodeUnknownEffect(ClaimAttemptRowSchema)(rows);

  return decoded[0] ?? null;
});

export const recordAttemptStart = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly startedAt: number;
  readonly allowRepublish?: boolean;
  readonly requirePublished?: boolean;
  readonly autonomousClaim?: AutonomousPublishClaim;
}) {
  const sql = yield* SqlClient.SqlClient;
  const allowRepublish = params.allowRepublish ?? false;
  const requirePublished = params.requirePublished ?? false;

  // Autonomous publishes read already-crawled R2 parts into Postgres without
  // hitting shared upstream origins, so bypass shared-origin crawl throttling.
  if (params.autonomousClaim !== undefined) {
    return yield* sql.withTransaction(
      claimAttemptRow(sql, params, allowRepublish, params.autonomousClaim, requirePublished),
    );
  }

  const group = sharedOriginGroup(params.source);

  if (group === null) {
    return yield* sql.withTransaction(
      claimAttemptRow(sql, params, allowRepublish, undefined, requirePublished),
    );
  }

  const peers = sharedOriginGroupSources(group);
  const lockKey = `${params.day}:${group}`;

  // Serialize claim-time group checks across overlapping ticks/lanes via a
  // transaction-scoped advisory lock (safe under Hyperdrive transaction pooling)
  // so peers queued in lanes cannot exceed the group concurrency limit or
  // bypass urg:aws 2 -> 1 refusal fallback / group cooldowns.
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtext('inventory.ingestion_source_day.group'), hashtext(${lockKey}))`;

      const peerRows = yield* sql`SELECT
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
        WHERE day = ${params.day}::date
          AND source IN ${sql.in(peers)}`;

      const decodedPeers = yield* Schema.decodeUnknownEffect(Schema.Array(IngestionSourceDay))(
        peerRows,
      );

      if (
        !canClaimSharedOriginGroup({
          source: params.source,
          days: decodedPeers,
          nowMs: params.startedAt,
        })
      ) {
        return null;
      }

      return yield* claimAttemptRow(sql, params, allowRepublish, undefined, requirePublished);
    }),
  );
});

/** The scheduler never picks up an attempt whose end was not written, so both
 * writes outlast a short database outage. Each applies once however often it is
 * sent, because it requires an attempt that has not ended. */
const attemptEndRetry = { schedule: Schedule.exponential("1 second"), times: 4 };

export const recordAttemptPublished = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly completedAt: number;
  readonly requirePublished?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;

  if (params.requirePublished) {
    yield* sql`UPDATE inventory.ingestion_source_day
      SET validation_rejected = false, last_completed_at = ${params.completedAt}, last_error = NULL
      WHERE source = ${params.source}
        AND day = ${params.day}::date
        AND last_run_id = ${params.runId}
        AND last_completed_at IS NULL
        AND published = true`.pipe(Effect.retry(attemptEndRetry));

    return;
  }

  yield* sql`UPDATE inventory.ingestion_source_day
    SET published = true, validation_rejected = false, last_completed_at = ${params.completedAt}, last_error = NULL
    WHERE source = ${params.source} AND day = ${params.day}::date AND last_run_id = ${params.runId} AND last_completed_at IS NULL`.pipe(
    Effect.retry(attemptEndRetry),
  );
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
  readonly requirePublished?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;

  const failedAttemptDelta =
    params.completedAt !== null &&
    (params.validationRejected || countsAsExternalFailure(params.error))
      ? 1
      : 0;

  const rows = params.requirePublished
    ? yield* sql`UPDATE inventory.ingestion_source_day
        SET validation_rejected = false,
          failed_attempts = failed_attempts + ${failedAttemptDelta},
          last_completed_at = ${params.completedAt},
          last_error = ${params.error.slice(0, 1000)}
        WHERE source = ${params.source}
          AND day = ${params.day}::date
          AND last_run_id = ${params.runId}
          AND last_completed_at IS NULL
          AND published = true
        RETURNING failed_attempts AS "failedAttempts", attempts`.pipe(Effect.retry(attemptEndRetry))
    : yield* sql`UPDATE inventory.ingestion_source_day
        SET validation_rejected = CASE WHEN published THEN false ELSE ${params.validationRejected} END,
          failed_attempts = failed_attempts + ${failedAttemptDelta},
          last_completed_at = ${params.completedAt},
          last_error = ${params.error.slice(0, 1000)}
        WHERE source = ${params.source} AND day = ${params.day}::date AND last_run_id = ${params.runId} AND last_completed_at IS NULL
        RETURNING failed_attempts AS "failedAttempts", attempts`.pipe(
        Effect.retry(attemptEndRetry),
      );

  const decoded = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ failedAttempts: Schema.Number, attempts: Schema.Number })),
  )(rows);

  return decoded[0] ?? null;
});

export const listStagedPartOrdinals = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
}) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ ordinal: Schema.Int })),
  )(
    yield* sql`SELECT ordinal::integer AS ordinal
      FROM inventory.source_census_part
      WHERE source = ${params.source}
        AND day = ${params.day}::date
        AND run_id = ${params.runId}`,
  );

  return new Set(rows.map((row) => row.ordinal));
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
