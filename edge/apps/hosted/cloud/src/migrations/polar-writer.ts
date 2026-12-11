import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createPolarWriter = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE billing.polar_legacy_grant (
    grant_id uuid PRIMARY KEY, previous_grant uuid REFERENCES billing.polar_legacy_grant(grant_id),
    environment text NOT NULL CHECK(environment IN ('production','sandbox')), organization_id text NOT NULL,
    legacy_generation text NOT NULL CHECK(legacy_generation ~ '^[0-9a-f]{64}$'), read_end text NOT NULL,
    snapshot_digest text NOT NULL CHECK(snapshot_digest ~ '^[0-9a-f]{64}$'), CHECK(grant_id <> previous_grant))`;
  yield* sql`CREATE TABLE billing.polar_writer (
    singleton boolean PRIMARY KEY CHECK(singleton), revision bigint NOT NULL CHECK(revision>=0),
    mode text NOT NULL CHECK(mode IN ('legacy','candidate','fenced')),
    environment text CHECK(environment IN ('production','sandbox')), organization_id text,
    grant_id uuid REFERENCES billing.polar_legacy_grant(grant_id), candidate_generation text,
    legacy_generation text, read_end text, snapshot_digest text,
    CHECK(mode<>'legacy' OR grant_id IS NOT NULL),
    CHECK(revision=0 OR (environment IS NOT NULL AND organization_id IS NOT NULL)),
    CHECK(mode<>'candidate' OR (candidate_generation IS NOT NULL AND legacy_generation IS NOT NULL
      AND snapshot_digest IS NOT NULL AND read_end IS NOT NULL)))`;
  yield* sql`INSERT INTO billing.polar_writer(singleton,revision,mode) VALUES(true,0,'fenced')`;
  yield* sql`CREATE TABLE billing.polar_rollback_release (
    writer_revision bigint PRIMARY KEY CHECK(writer_revision>0),
    environment text NOT NULL CHECK(environment IN ('production','sandbox')), organization_id text NOT NULL,
    legacy_generation text NOT NULL CHECK(legacy_generation ~ '^[0-9a-f]{64}$'), read_end text NOT NULL,
    snapshot_digest text NOT NULL CHECK(snapshot_digest ~ '^[0-9a-f]{64}$'),
    previous_grant uuid REFERENCES billing.polar_legacy_grant(grant_id))`;
});
