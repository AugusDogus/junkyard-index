import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createPypCrawlLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE crawl_budget.pyp_day (
    day date PRIMARY KEY,
    deployment_id text NOT NULL,
    writer_from bigint NOT NULL,
    writer_until bigint NOT NULL,
    run_id uuid,
    workflow_run_id text,
    sealed_at bigint,
    CHECK ((run_id IS NULL) = (workflow_run_id IS NULL)),
    CHECK (writer_from < writer_until),
    CHECK (writer_from >= extract(epoch FROM day::timestamp) * 1000),
    CHECK (writer_until <= extract(epoch FROM (day + 1)::timestamp) * 1000)
  )`;
  yield* sql`CREATE UNIQUE INDEX pyp_single_open_day ON crawl_budget.pyp_day ((true))
    WHERE sealed_at IS NULL`;
  yield* sql`CREATE TABLE crawl_budget.pyp_day_scope (
    day date NOT NULL REFERENCES crawl_budget.pyp_day,
    scope_id text NOT NULL REFERENCES crawl_budget.scope,
    yard text,
    daily_limit integer NOT NULL,
    pacing_ms integer NOT NULL,
    block_ms integer NOT NULL,
    opening_next_send_at timestamptz NOT NULL,
    closing_next_send_at timestamptz,
    PRIMARY KEY (day, scope_id),
    UNIQUE NULLS NOT DISTINCT (day, yard)
  )`;
  yield* sql`CREATE TABLE crawl_budget.pyp_attempt (
    id uuid PRIMARY KEY REFERENCES crawl_budget.attempt,
    day date NOT NULL REFERENCES crawl_budget.pyp_day,
    alias text NOT NULL CHECK (alias IN ('www.pyp.com','pyp.com','www.lkqpickyourpart.com','lkqpickyourpart.com')),
    yard text,
    FOREIGN KEY (day, yard) REFERENCES crawl_budget.pyp_day_scope (day, yard)
  )`;
  yield* sql`CREATE INDEX pyp_attempt_day ON crawl_budget.pyp_attempt (day)`;
});
