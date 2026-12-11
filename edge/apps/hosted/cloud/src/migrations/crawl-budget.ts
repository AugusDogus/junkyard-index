import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createCrawlBudget = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE SCHEMA crawl_budget`;
  yield* sql`CREATE TABLE crawl_budget.scope (
    id text PRIMARY KEY CHECK (id ~ '^(host|yard):.+$'),
    daily_limit integer NOT NULL CHECK (daily_limit > 0),
    vercel_reserve integer NOT NULL CHECK (vercel_reserve BETWEEN 0 AND daily_limit),
    pacing_ms integer NOT NULL CHECK (pacing_ms > 0),
    block_ms integer NOT NULL CHECK (block_ms > 0),
    next_send_at timestamptz NOT NULL DEFAULT '-infinity',
    usage_day date,
    used integer NOT NULL DEFAULT 0 CHECK (used >= 0),
    candidate_used integer NOT NULL DEFAULT 0 CHECK (candidate_used BETWEEN 0 AND used)
  )`;

  // Multiple source-local codes and destinations can share one physical yard.
  yield* sql`CREATE TABLE crawl_budget.inventory_route (
    source text NOT NULL,
    local_yard text NOT NULL,
    host_scope text NOT NULL REFERENCES crawl_budget.scope CHECK (host_scope LIKE 'host:%'),
    yard_scope text NOT NULL REFERENCES crawl_budget.scope CHECK (yard_scope LIKE 'yard:%'),
    PRIMARY KEY (source, local_yard, host_scope)
  )`;
  yield* sql`CREATE TABLE crawl_budget.discovery_route (
    source text NOT NULL,
    url text NOT NULL,
    host_scope text NOT NULL REFERENCES crawl_budget.scope CHECK (host_scope LIKE 'host:%'),
    PRIMARY KEY (source, url, host_scope)
  )`;
  yield* sql`CREATE TABLE crawl_budget.attempt (
    id uuid PRIMARY KEY,
    stack text NOT NULL CHECK (stack IN ('vercel','cloudflare')),
    host_scope text NOT NULL REFERENCES crawl_budget.scope CHECK (host_scope LIKE 'host:%'),
    yard_scope text REFERENCES crawl_budget.scope CHECK (yard_scope LIKE 'yard:%'),
    admitted_at timestamptz NOT NULL,
    finished_at timestamptz,
    outcome jsonb,
    CHECK ((outcome IS NULL) = (finished_at IS NULL))
  )`;
  yield* sql`CREATE UNIQUE INDEX pending_host ON crawl_budget.attempt(host_scope)
    WHERE finished_at IS NULL`;
  yield* sql`CREATE UNIQUE INDEX pending_yard ON crawl_budget.attempt(yard_scope)
    WHERE finished_at IS NULL AND yard_scope IS NOT NULL`;
});
