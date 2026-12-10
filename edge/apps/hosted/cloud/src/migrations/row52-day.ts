import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createRow52Day = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE crawl_budget.row52_day (
    day date PRIMARY KEY,
    stack text NOT NULL CHECK (stack IN ('vercel','cloudflare')),
    run_id uuid UNIQUE,
    CHECK ((stack='cloudflare') = (run_id IS NOT NULL))
  )`;
});
