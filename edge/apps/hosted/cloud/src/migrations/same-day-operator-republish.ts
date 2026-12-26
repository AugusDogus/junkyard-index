import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Expand-safe migration enabling operator-triggered same-day republishes while
// keeping cron once-a-day and preserving crawl_publication's (source, yard, day)
// ledger key.
export const allowSameDayOperatorRepublish = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // 1. Allow multiple accepted source_census runs on the same (source, day).
  //    PRIMARY KEY (source, day, run_id) and UNIQUE (source, run_id) stay intact.
  yield* sql`DROP INDEX IF EXISTS inventory.one_source_publication_per_day`;

  // 2. Widen source_census_published_yard PK so each run keeps its own yard ledger.
  yield* sql`ALTER TABLE inventory.source_census_published_yard
    DROP CONSTRAINT IF EXISTS source_census_published_yard_pkey,
    ADD PRIMARY KEY (source, day, run_id, code)`;

  // 3. Allow multiple alert sequence entries for the same (source, yard, day)
  //    when crawl_publication advances committed_at on a same-day republish.
  //    PRIMARY KEY (sequence) and FK (source, yard, day) stay intact.
  yield* sql`ALTER TABLE alerts.search_publication
    DROP CONSTRAINT IF EXISTS search_publication_source_yard_day_key`;

  yield* sql`CREATE OR REPLACE FUNCTION alerts.record_publication() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
    DECLARE next_sequence bigint;
    BEGIN
      IF TG_OP = 'UPDATE' AND NOT (NEW.committed_at IS DISTINCT FROM OLD.committed_at) THEN
        RETURN NULL;
      END IF;
      UPDATE alerts.transfer_generation SET current_sequence=current_sequence+1
        WHERE singleton RETURNING current_sequence INTO next_sequence;
      IF FOUND THEN
        IF NEW.committed_at IS NULL THEN RAISE EXCEPTION 'Searchable publication lacks its commit timestamp'; END IF;
        INSERT INTO alerts.search_publication VALUES(next_sequence,NEW.source,NEW.yard,NEW.day,NEW.committed_at,NEW.digest);
      END IF;
      RETURN NULL;
    END $body$`;

  yield* sql`DROP TRIGGER IF EXISTS advance_alert_publication ON inventory.crawl_publication`;
  yield* sql`CREATE TRIGGER advance_alert_publication AFTER INSERT OR UPDATE ON inventory.crawl_publication
    FOR EACH ROW EXECUTE FUNCTION alerts.record_publication()`;
});
