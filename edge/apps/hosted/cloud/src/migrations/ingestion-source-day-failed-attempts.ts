import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const addIngestionSourceDayFailedAttempts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE inventory.ingestion_source_day
    ADD COLUMN IF NOT EXISTS failed_attempts integer NOT NULL DEFAULT 0 CHECK(failed_attempts >= 0)`;

  yield* sql`UPDATE inventory.ingestion_source_day
    SET failed_attempts = CASE
      WHEN attempts > 3 THEN 1
      ELSE attempts
    END
    WHERE failed_attempts = 0
      AND NOT published
      AND last_completed_at IS NOT NULL
      AND coalesce(last_error, '') <> 'Pass soft deadline reached; checkpoint saved for resume.'
      AND coalesce(last_error, '') !~ '^Pass cooldown saved; checkpoint resumes after [0-9]+ ms\.$'`;
});
