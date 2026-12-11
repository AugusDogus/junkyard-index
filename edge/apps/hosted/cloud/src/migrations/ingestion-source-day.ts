import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createIngestionSourceDay = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS inventory.ingestion_source_day (
    source text NOT NULL,
    day date NOT NULL,
    attempts integer NOT NULL DEFAULT 0 CHECK(attempts >= 0),
    published boolean NOT NULL DEFAULT false,
    validation_rejected boolean NOT NULL DEFAULT false,
    last_started_at bigint,
    last_completed_at bigint,
    last_run_id text,
    last_error text,
    PRIMARY KEY (source, day)
  )`;
});
