import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createPullapartJointDemand = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE crawl_budget.pullapart_day (
    day date PRIMARY KEY, mode text NOT NULL CHECK (mode IN ('independent','paired','fenced')),
    worker_run uuid UNIQUE, baseline_sha256 text CHECK (baseline_sha256 ~ '^[0-9a-f]{64}$'),
    ordinary_run uuid UNIQUE, workflow_run text UNIQUE, sealed_at timestamptz,
    CHECK ((ordinary_run IS NULL) = (workflow_run IS NULL)),
    CHECK (mode != 'paired' OR (worker_run IS NOT NULL AND baseline_sha256 IS NOT NULL)))`;
  yield* sql`CREATE TABLE crawl_budget.pullapart_slot (
    day date NOT NULL REFERENCES crawl_budget.pullapart_day, logical_key text NOT NULL CHECK(logical_key ~ '^[0-9a-f]{64}$'),
    locator_sha256 text NOT NULL CHECK(locator_sha256 ~ '^[0-9a-f]{64}$'),
    attempt_id uuid NOT NULL UNIQUE, worker_demand boolean NOT NULL DEFAULT false,
    ordinary_checkpoint jsonb, accepted boolean,
    CHECK(ordinary_checkpoint IS NULL OR jsonb_typeof(ordinary_checkpoint)='object'),
    CHECK(accepted IS NULL OR (ordinary_checkpoint IS NOT NULL AND worker_demand)),
    PRIMARY KEY(day,logical_key), UNIQUE(day,locator_sha256))`;
});
