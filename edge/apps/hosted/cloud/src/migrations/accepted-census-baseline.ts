import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createAcceptedCensusBaseline = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE inventory.accepted_census_baseline (
    source text NOT NULL, yard text NOT NULL, run_id text NOT NULL, source_run_id text NOT NULL,
    published_at bigint NOT NULL CHECK(published_at > 0), accepted integer NOT NULL CHECK(accepted > 0),
    sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'), PRIMARY KEY(source,yard),
    FOREIGN KEY(source,yard) REFERENCES inventory.yard(source,code))`;
});
