import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { pypHostScope, pypYardScope, validPypTarget, type PypAdmission } from "./pyp-protocol.ts";

const booking = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ until: Schema.Int })));

// The day lock serializes a first sender binding with every admission and with closure.
export const pypBookingUntil = (request: PypAdmission, at: number) =>
  Effect.gen(function* () {
    if (!validPypTarget(request)) return null;

    const sql = yield* SqlClient.SqlClient;
    const scope = request.yard === null ? pypHostScope : pypYardScope(request.yard);

    const [row] = yield* booking(
      yield* sql`
      SELECT d.writer_until::float8 AS until
      FROM crawl_budget.pyp_day d
      JOIN crawl_budget.pyp_day_scope s USING (day)
      JOIN crawl_budget.pyp_day_scope h ON h.day = d.day AND h.yard IS NULL
      JOIN crawl_budget.scope qs ON qs.id = s.scope_id
      JOIN crawl_budget.scope qh ON qh.id = h.scope_id
      WHERE d.day::text = ${request.day} AND d.sealed_at IS NULL
        AND d.writer_from <= ${at} AND ${at} < d.writer_until
        AND d.deployment_id = ${request.deploymentId}
        AND (d.run_id IS NULL OR (d.run_id = ${request.runId} AND d.workflow_run_id = ${request.workflowRunId}))
        AND s.scope_id = ${scope}
        AND (qs.daily_limit, qs.pacing_ms, qs.block_ms, qs.vercel_reserve) =
          (s.daily_limit, s.pacing_ms, s.block_ms, s.daily_limit)
        AND (qh.daily_limit, qh.pacing_ms, qh.block_ms, qh.vercel_reserve) =
          (h.daily_limit, h.pacing_ms, h.block_ms, h.daily_limit)
      FOR UPDATE OF d`,
    );

    return row?.until ?? null;
  });

export const bindPypAttempt = (request: PypAdmission) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE crawl_budget.pyp_day SET run_id = ${request.runId}, workflow_run_id = ${request.workflowRunId}
      WHERE day = ${request.day}::date AND run_id IS NULL`;
    yield* sql`INSERT INTO crawl_budget.pyp_attempt (id, day, alias, yard)
      VALUES (${request.id}, ${request.day}::date, ${request.url.hostname}, ${request.yard})`;
  });

// Regular admissions retain the spare-capacity rules. PYP has a frozen single sender.
export const pypScopes = (yard: string | null) => (yard === null ? [] : [pypYardScope(yard)]);
