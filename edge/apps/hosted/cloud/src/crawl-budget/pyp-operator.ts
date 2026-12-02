import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { databaseTime } from "./clock.ts";
import { pypAliases, pypHostScope, pypYardScope, type PypBooking } from "./pyp-protocol.ts";

const utcDay = (day: string) => Date.parse(day + "T00:00:00Z");
const msPerDay = 86_400_000;
const graceMs = 800_000;
const aliasScopes = pypAliases.map((alias) => "host:" + alias);

export const openPypDay = (booking: PypBooking, time = databaseTime) =>
  Effect.gen(function* () {
    const { day, deploymentId, writerFrom, writerUntil, host, stores } = booking;
    const start = utcDay(day);

    if (
      !Number.isFinite(start) ||
      new Date(start).toISOString().slice(0, 10) !== day ||
      writerFrom < start ||
      writerFrom >= writerUntil ||
      writerUntil > start + msPerDay ||
      new Set(stores.map(({ yard }) => yard)).size !== stores.length
    )
      return false;

    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* time;

        if (now >= writerFrom) return false;

        const scopes = [
          { id: pypHostScope, yard: null, ...host },
          ...stores.map(({ yard, policy }) => ({ id: pypYardScope(yard), yard, ...policy })),
        ];

        const scopeIds = scopes.map(({ id }) => id);

        const pending = yield* sql`SELECT 1 FROM crawl_budget.attempt a
          WHERE a.finished_at IS NULL AND
            (a.host_scope IN ${sql.in(aliasScopes)} OR a.yard_scope IN ${sql.in(scopeIds)})
          UNION ALL SELECT 1 FROM crawl_budget.scope
          WHERE id IN ${sql.in(scopeIds)} AND pending_group IS NOT NULL LIMIT 1`;

        const aliasCooldown = yield* sql`SELECT 1 FROM crawl_budget.scope
          WHERE id IN ${sql.in(aliasScopes.filter((id) => id !== pypHostScope))}
            AND next_send_at > ${new Date(start).toISOString()}::timestamptz LIMIT 1`;

        if (pending.length || aliasCooldown.length) return false;

        const inserted = yield* sql`INSERT INTO crawl_budget.pyp_day
          (day, deployment_id, writer_from, writer_until)
          VALUES (${day}::date, ${deploymentId}, ${writerFrom}, ${writerUntil})
          ON CONFLICT DO NOTHING RETURNING day`;

        if (!inserted.length) return false;

        yield* Effect.forEach(scopes, ({ id, yard, dailyLimit, pacingMs, blockMs }) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO crawl_budget.scope (id, daily_limit, vercel_reserve, pacing_ms, block_ms)
              VALUES (${id}, ${dailyLimit}, ${dailyLimit}, ${pacingMs}, ${blockMs})
              ON CONFLICT (id) DO UPDATE SET daily_limit=excluded.daily_limit,
                vercel_reserve=excluded.vercel_reserve, pacing_ms=excluded.pacing_ms, block_ms=excluded.block_ms`;
            yield* sql`INSERT INTO crawl_budget.pyp_day_scope
              (day, scope_id, yard, daily_limit, pacing_ms, block_ms, opening_next_send_at)
              SELECT ${day}::date, id, ${yard}, daily_limit, pacing_ms, block_ms,
                CASE WHEN next_send_at > ${new Date(start).toISOString()}::timestamptz THEN next_send_at
                  ELSE '-infinity'::timestamptz END
              FROM crawl_budget.scope WHERE id = ${id}`;
          }),
        );

        return true;
      }),
    );
  });

export const sealPypDay = (day: string, time = databaseTime) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Admission and finish also lock the pooled host before changing the day.
        yield* sql`SELECT id FROM crawl_budget.scope WHERE id = ${pypHostScope} FOR UPDATE`;
        const now = yield* time;

        if (!(now >= utcDay(day) + msPerDay + graceMs)) return false;

        const sealed = yield* sql`UPDATE crawl_budget.pyp_day d SET sealed_at = ${now}
          WHERE d.day::text = ${day} AND d.sealed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM crawl_budget.attempt a
            WHERE a.finished_at IS NULL AND (a.host_scope IN ${sql.in(aliasScopes)}
              OR a.yard_scope IN (SELECT scope_id FROM crawl_budget.pyp_day_scope WHERE day = d.day)))
          AND NOT EXISTS (SELECT 1 FROM crawl_budget.pyp_day_scope s JOIN crawl_budget.scope q ON q.id = s.scope_id
            WHERE s.day = d.day AND (q.pending_group IS NOT NULL
              OR q.next_send_at = 'infinity' OR s.opening_next_send_at = 'infinity'))
          RETURNING day`;

        if (!sealed.length) return false;

        yield* sql`UPDATE crawl_budget.pyp_day_scope s SET closing_next_send_at =
            CASE WHEN q.next_send_at <= (d.day::timestamp AT TIME ZONE 'UTC')
              THEN s.opening_next_send_at ELSE q.next_send_at END
          FROM crawl_budget.scope q, crawl_budget.pyp_day d
          WHERE s.scope_id = q.id AND s.day = d.day AND s.day::text = ${day}`;

        return true;
      }),
    );
  });

const capturedRow = Schema.Struct({
  deploymentId: Schema.String,
  capturedAt: Schema.Int,
  pendingAtOpen: Schema.Int,
  pendingAtClose: Schema.Int,
  unresolvedDeliveries: Schema.Int,
  attempts: Schema.Int,
  ledger: Schema.Unknown,
});

export const readPypDay = (day: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

        const [record] = yield* Schema.decodeUnknownEffect(Schema.Array(capturedRow))(
          yield* sql`
          WITH selected AS (
            SELECT * FROM crawl_budget.pyp_day
            WHERE day::text = ${day} AND sealed_at IS NOT NULL AND run_id IS NOT NULL
          ), snapshot AS (
            SELECT s.scope_id, s.yard, jsonb_build_object(
              'dailyLimit', s.daily_limit, 'pacingMs', s.pacing_ms, 'blockMs', s.block_ms,
              'openingNextSendAt', CASE WHEN isfinite(s.opening_next_send_at)
                THEN extract(epoch FROM s.opening_next_send_at) * 1000 ELSE 0 END,
              'closingNextSendAt', CASE WHEN isfinite(s.closing_next_send_at)
                THEN extract(epoch FROM s.closing_next_send_at) * 1000 ELSE 0 END
            ) AS policy
            FROM crawl_budget.pyp_day_scope s JOIN selected d USING (day)
          ), rows AS (
            SELECT a.id, a.stack, p.alias AS host, p.yard,
              extract(epoch FROM a.admitted_at) * 1000 AS "admittedAt",
              extract(epoch FROM a.finished_at) * 1000 AS "finishedAt",
              a.outcome
            FROM selected d JOIN crawl_budget.pyp_attempt p USING (day)
            JOIN crawl_budget.attempt a ON a.id = p.id
          ), audit AS (
            SELECT a.*
            FROM crawl_budget.attempt a CROSS JOIN selected d
            WHERE (a.host_scope IN ${sql.in(aliasScopes)}
              OR a.yard_scope IN (SELECT scope_id FROM snapshot)
              OR EXISTS (SELECT 1 FROM crawl_budget.attempt_yard y JOIN snapshot s ON s.scope_id = y.yard_scope
                WHERE y.attempt_id = a.id))
              AND a.admitted_at < (d.day + 1)::timestamp AT TIME ZONE 'UTC'
              AND (a.finished_at IS NULL OR a.finished_at >= d.day::timestamp AT TIME ZONE 'UTC')
          )
          SELECT d.deployment_id AS "deploymentId",
            floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS "capturedAt",
            (SELECT count(*)::float8 FROM audit
              WHERE admitted_at < d.day::timestamp AT TIME ZONE 'UTC'
                AND (finished_at IS NULL OR finished_at >= d.day::timestamp AT TIME ZONE 'UTC')) AS "pendingAtOpen",
            (SELECT count(*)::float8 FROM audit
              WHERE admitted_at < (d.day + 1)::timestamp AT TIME ZONE 'UTC'
                AND (finished_at IS NULL OR finished_at >= (d.day + 1)::timestamp AT TIME ZONE 'UTC')) AS "pendingAtClose",
            (SELECT count(*)::float8 FROM audit a
              WHERE a.admitted_at >= d.day::timestamp AT TIME ZONE 'UTC'
                AND a.admitted_at < (d.day + 1)::timestamp AT TIME ZONE 'UTC'
                AND (a.outcome IS NULL OR NOT EXISTS (SELECT 1 FROM rows WHERE id = a.id))) AS "unresolvedDeliveries",
            (SELECT count(*)::float8 FROM rows) AS attempts,
            jsonb_build_object(
              'day', d.day::text,
              'sender', jsonb_build_object('stack', 'vercel', 'source', 'pyp',
                'runId', d.run_id, 'workflowRunId', d.workflow_run_id, 'deploymentId', d.deployment_id),
              'writerFrom', d.writer_from, 'writerUntil', d.writer_until,
              'host', (SELECT policy FROM snapshot WHERE yard IS NULL),
              'stores', (SELECT jsonb_agg(jsonb_build_object('yard', yard, 'policy', policy) ORDER BY yard) FROM snapshot WHERE yard IS NOT NULL),
              'attempts', (SELECT coalesce(jsonb_agg(rows ORDER BY "admittedAt", id), '[]') FROM rows)
            ) AS ledger
          FROM selected d`,
        );

        return record ?? null;
      }),
    );
  });
