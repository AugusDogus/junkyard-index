import { createHash } from "node:crypto";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { IngestionDay, IngestionSourceDay } from "./contracts.ts";
import { previousSourceCensus, seedSourceCensusBaseline } from "../publication/baseline.ts";

const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

export const listSourceDays = Effect.fnUntraced(function* (day: typeof IngestionDay.Type) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT
    source,
    to_char(day, 'YYYY-MM-DD') AS day,
    attempts,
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

export const readPausedSourceSet = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        ownerPaused: Schema.Array(Schema.String),
        flagPaused: Schema.Array(Schema.String),
      }),
    ),
  )(
    yield* sql`SELECT owner_paused AS "ownerPaused", flag_paused AS "flagPaused" FROM inventory.source_pause WHERE singleton`,
  );

  const row = rows[0];

  return new Set([...(row?.ownerPaused ?? []), ...(row?.flagPaused ?? [])]);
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

  yield* sql`INSERT INTO inventory.ingestion_source_day(source, day, attempts, published, validation_rejected, last_started_at, last_run_id)
    VALUES(${params.source}, ${params.day}::date, 1, false, false, ${params.startedAt}, ${params.runId})
    ON CONFLICT(source, day) DO UPDATE SET
      attempts = inventory.ingestion_source_day.attempts + 1,
      last_started_at = ${params.startedAt},
      last_run_id = ${params.runId}`;
});

export const recordAttemptPublished = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly completedAt: number;
}) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE inventory.ingestion_source_day
    SET published = true, validation_rejected = false, last_completed_at = ${params.completedAt}, last_error = NULL
    WHERE source = ${params.source} AND day = ${params.day}::date`;
});

export const recordAttemptFailed = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly completedAt: number;
  readonly validationRejected: boolean;
  readonly error: string;
}) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE inventory.ingestion_source_day
    SET validation_rejected = ${params.validationRejected},
      last_completed_at = ${params.completedAt},
      last_error = ${params.error.slice(0, 1000)}
    WHERE source = ${params.source} AND day = ${params.day}::date`;
});

/**
 * Ensures a source has a baseline row in `inventory.source_census_baseline` before
 * its first native census publication. When already seeded or previously published,
 * returns immediately without mutating anything.
 */
export const ensureSourceBaseline = Effect.fnUntraced(function* (
  source: IngestionSource,
  startedAt: number,
) {
  const existing = yield* previousSourceCensus(source).pipe(Effect.option);

  if (Option.isSome(existing)) return existing.value;

  const sql = yield* SqlClient.SqlClient;

  const yardCounts = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ code: Schema.NonEmptyString, accepted: natural })),
  )(
    yield* sql`SELECT location_code AS code, count(*)::integer AS accepted
      FROM inventory.vehicle
      WHERE source = ${source} AND missing_since_at IS NULL
      GROUP BY location_code
      ORDER BY location_code COLLATE "C"`,
  );

  const accepted = yardCounts.reduce((sum, row) => sum + row.accepted, 0);

  if (accepted > 0 && yardCounts.length > 0) {
    const publishedAt = Math.max(1, startedAt - 1);

    const sha256 = createHash("sha256")
      .update(JSON.stringify({ source, publishedAt, accepted, yards: yardCounts }))
      .digest("hex");

    yield* seedSourceCensusBaseline({
      source,
      runId: `bootstrap-${source}-${publishedAt}`,
      publishedAt,
      accepted,
      sha256,
      yards: yardCounts,
    });

    return yield* previousSourceCensus(source);
  }

  // Brand-new source with zero prior vehicles in Postgres: seed minimal sentinel baseline.
  const publishedAt = Math.max(1, startedAt - 1);

  const sha256 = createHash("sha256")
    .update(JSON.stringify({ source, publishedAt, empty: true }))
    .digest("hex");

  yield* seedSourceCensusBaseline({
    source,
    runId: `bootstrap-empty-${source}-${publishedAt}`,
    publishedAt,
    accepted: 1,
    sha256,
    yards: [{ code: "__bootstrap__", accepted: 1 }],
  });

  return yield* previousSourceCensus(source);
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
