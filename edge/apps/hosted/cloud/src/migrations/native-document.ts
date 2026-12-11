import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createNativeDocument = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE crawl_budget.native_document (
    attempt_id uuid PRIMARY KEY REFERENCES crawl_budget.native_attempt,
    status smallint NOT NULL CHECK (status = 200),
    content_type text NOT NULL CHECK (length(content_type) BETWEEN 1 AND 128),
    bytes integer NOT NULL CHECK (bytes > 0 AND bytes <= 16777216),
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$')
  )`;
  // A passive observation never creates an admission, changes a scope or grants egress.
  yield* sql`CREATE TABLE crawl_budget.native_observation (
    attempt_id uuid PRIMARY KEY,
    identity jsonb NOT NULL CHECK (identity->>'stack' = 'vercel' AND (identity->>'attemptId')::uuid = attempt_id),
    witness jsonb NOT NULL
  )`;
  // A retry of an upload is idempotent. A second child cannot fork the
  // observed redirect chain or restart it from the same catalog donor.
  yield* sql`CREATE UNIQUE INDEX native_observed_next_hop ON crawl_budget.native_observation
    ((witness->'outcome'->>'redirectFrom')) WHERE witness->'outcome'->>'redirectFrom' IS NOT NULL`;
  yield* sql`CREATE UNIQUE INDEX native_observed_first_hop ON crawl_budget.native_observation
    ((witness->'outcome'->'donor'->>'catalogAttemptId'), (witness->'outcome'->'donor'->>'yard'),
     (witness->'outcome'->'donor'->>'stock')) WHERE witness->'outcome'->>'hop'='1'`;
});
