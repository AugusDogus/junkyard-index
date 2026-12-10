import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Admission, Stack } from "../crawl-budget/protocol.ts";

export class Row52DayUnavailable extends Schema.TaggedError<Row52DayUnavailable>()(
  "Row52DayUnavailable",
  {},
) {}

// Called under the host budget lock, immediately before the attempt is charged. A first
// ordinary admission claims the date. A candidate date must already name its owning run.
export const ownsRow52Day = (request: Admission, stack: Stack, day: string, selectedDay?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    if (stack === "vercel") {
      yield* sql`INSERT INTO crawl_budget.row52_day(day,stack) VALUES (${day}::date,'vercel')
        ON CONFLICT(day) DO NOTHING`;

      const owner = yield* sql`SELECT 1 FROM crawl_budget.row52_day
        WHERE day=${day}::date AND stack='vercel' FOR SHARE`;

      return owner.length === 1;
    }

    if (selectedDay !== day || request.source !== "row52" || !("native" in request)) return false;

    const owner = yield* sql`SELECT 1 FROM crawl_budget.row52_day
      WHERE day=${day}::date AND stack='cloudflare' AND run_id=${request.native.runId}::uuid FOR SHARE`;

    return owner.length === 1;
  });
