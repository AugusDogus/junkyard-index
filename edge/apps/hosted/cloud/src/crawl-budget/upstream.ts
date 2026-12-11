import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Completion } from "./protocol.ts";

// The caller holds this upstream row until the attempt and all yards commit.
export const availableUpstream = (id: string, at: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql`SELECT 1 FROM crawl_budget.upstream WHERE id=${id}
      AND pending IS NULL AND next_send_at <= ${at}::timestamptz
      AND (SELECT count(*) FROM unnest(completions) t
           WHERE t > ${at}::timestamptz - window_ms * interval '1 millisecond') < max_requests`;

    return rows.length === 1;
  });

export const finishUpstream = (
  receipt: Completion,
  at: string,
  blocked: boolean,
  retryAt: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Count unanswered attempts too. Measuring the rolling window from
    // completion is conservative when dispatch follows admission by up to 1s.
    yield* sql`UPDATE crawl_budget.upstream u SET pending=NULL,
      completions=array_append(ARRAY(SELECT t FROM unnest(u.completions) t
        WHERE t > ${at}::timestamptz - window_ms * interval '1 millisecond'), ${at}::timestamptz),
      next_send_at=greatest(next_send_at, ${at}::timestamptz + pacing_ms * interval '1 millisecond',
        CASE WHEN ${blocked} AND ${retryAt}::timestamptz <= ${at}::timestamptz
          THEN ${at}::timestamptz + block_ms * interval '1 millisecond' ELSE ${retryAt}::timestamptz END)
      WHERE u.id=(SELECT upstream FROM crawl_budget.native_attempt WHERE attempt_id=${receipt.id})
        AND pending=${receipt.id}`;
  });
