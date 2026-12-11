import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Enrollment is provisioned only after the producer rollout and traffic audit.
export const createPartsGaloreDay = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE crawl_budget.partsgalore_day (
    day date PRIMARY KEY,
    run_id uuid NOT NULL UNIQUE,
    attempt_id uuid NOT NULL UNIQUE,
    previous_run_id text NOT NULL,
    previous_digest text NOT NULL CHECK (previous_digest ~ '^[a-f0-9]{64}$'),
    previous_published_at bigint NOT NULL CHECK (previous_published_at > 0),
    previous_accepted integer NOT NULL CHECK (previous_accepted >= 500),
    coverage_sha256 text NOT NULL CHECK (coverage_sha256 ~ '^[a-f0-9]{64}$'),
    drained_at timestamptz NOT NULL,
    CHECK (previous_published_at < extract(epoch from drained_at)*1000)
  )`;
});
