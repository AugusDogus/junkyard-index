import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createGroupedCrawlBudget = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A provider can meter several physical hosts together. Keep its rolling
  // history bounded by the measured maximum, including across UTC midnight.
  yield* sql`CREATE TABLE crawl_budget.upstream (
    id text PRIMARY KEY,
    window_ms integer NOT NULL CHECK (window_ms > 0),
    max_requests integer NOT NULL CHECK (max_requests > 0),
    pacing_ms integer NOT NULL CHECK (pacing_ms > 0),
    block_ms integer NOT NULL CHECK (block_ms > 0),
    next_send_at timestamptz NOT NULL DEFAULT '-infinity',
    completions timestamptz[] NOT NULL DEFAULT '{}',
    pending uuid REFERENCES crawl_budget.attempt
  )`;
  yield* sql`CREATE TABLE crawl_budget.native_host (
    source text NOT NULL,
    host_scope text NOT NULL REFERENCES crawl_budget.scope CHECK (host_scope LIKE 'host:%'),
    upstream text REFERENCES crawl_budget.upstream,
    PRIMARY KEY (source, host_scope)
  )`;
  // Only trusted policy provisioning writes these rows. The same physical
  // target and body cannot name two different sets of source-local yards.
  yield* sql`CREATE TABLE crawl_budget.native_route (
    source text NOT NULL, host_scope text NOT NULL,
    method text NOT NULL CHECK (method IN ('GET','POST')),
    target_sha256 text NOT NULL CHECK (target_sha256 ~ '^[0-9a-f]{64}$'),
    request_body_sha256 text NOT NULL CHECK (request_body_sha256 ~ '^[0-9a-f]{64}$'),
    local_yards text[] NOT NULL,
    PRIMARY KEY (source, host_scope, method, target_sha256, request_body_sha256),
    FOREIGN KEY (source,host_scope) REFERENCES crawl_budget.native_host
  )`;
  yield* sql`CREATE TABLE crawl_budget.native_attempt (
    attempt_id uuid PRIMARY KEY REFERENCES crawl_budget.attempt,
    source text NOT NULL, method text NOT NULL CHECK (method IN ('GET','POST')),
    target_sha256 text NOT NULL CHECK (target_sha256 ~ '^[0-9a-f]{64}$'),
    request_body_sha256 text NOT NULL CHECK (request_body_sha256 ~ '^[0-9a-f]{64}$'),
    local_yards text[] NOT NULL, run_id uuid NOT NULL,
    logical_key_sha256 text NOT NULL CHECK (logical_key_sha256 ~ '^[0-9a-f]{64}$'),
    upstream text REFERENCES crawl_budget.upstream
  )`;
  yield* sql`CREATE TABLE crawl_budget.attempt_yard (
    attempt_id uuid NOT NULL REFERENCES crawl_budget.native_attempt,
    yard_scope text NOT NULL REFERENCES crawl_budget.scope CHECK (yard_scope LIKE 'yard:%'),
    PRIMARY KEY (attempt_id, yard_scope)
  )`;
  // The marker is set only for pending grouped requests, on every physical yard.
  // Existing single-yard attempts keep their original unique pending index.
  yield* sql`ALTER TABLE crawl_budget.scope ADD COLUMN pending_group uuid REFERENCES crawl_budget.native_attempt`;
});
