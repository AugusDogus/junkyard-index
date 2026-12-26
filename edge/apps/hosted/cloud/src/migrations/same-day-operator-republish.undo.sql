-- Schema undo for migration 72_same_day_operator_republish.
-- Restores the single-publication-per-day constraints on inventory.source_census,
-- inventory.source_census_published_yard, and alerts.search_publication, and
-- restores the INSERT-only advance_alert_publication trigger on
-- inventory.crawl_publication.
--
-- Precondition (safe condition):
--   Before running this undo, verify that NO (source, day) has more than one
--   accepted run in inventory.source_census (receipt IS NOT NULL), NO
--   (source, day, code) has more than one row in
--   inventory.source_census_published_yard, and NO (source, yard, day) has
--   more than one row in alerts.search_publication.
--
--   If two runs already exist on the same day, this transaction fails cleanly
--   and rolls back without partial schema changes. Archive or prune earlier
--   same-day rows first if rolling back after a same-day republish has run.
--
-- Note: to re-apply migration 72 via PgMigrator after running this undo,
-- delete migration_id = 72 from effect_sql_migrations first.

BEGIN;

DROP TRIGGER IF EXISTS advance_alert_publication ON inventory.crawl_publication;

CREATE OR REPLACE FUNCTION alerts.record_publication() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
  DECLARE next_sequence bigint;
  BEGIN
    UPDATE alerts.transfer_generation SET current_sequence=current_sequence+1
      WHERE singleton RETURNING current_sequence INTO next_sequence;
    IF FOUND THEN
      IF NEW.committed_at IS NULL THEN RAISE EXCEPTION 'Searchable publication lacks its commit timestamp'; END IF;
      INSERT INTO alerts.search_publication VALUES(next_sequence,NEW.source,NEW.yard,NEW.day,NEW.committed_at,NEW.digest);
    END IF;
    RETURN NULL;
  END $body$;

CREATE TRIGGER advance_alert_publication AFTER INSERT ON inventory.crawl_publication
  FOR EACH ROW EXECUTE FUNCTION alerts.record_publication();

ALTER TABLE alerts.search_publication
  ADD CONSTRAINT search_publication_source_yard_day_key UNIQUE (source, yard, day);

ALTER TABLE inventory.source_census_published_yard
  DROP CONSTRAINT IF EXISTS source_census_published_yard_pkey,
  ADD PRIMARY KEY (source, day, code);

CREATE UNIQUE INDEX one_source_publication_per_day ON inventory.source_census(source, day)
  WHERE receipt IS NOT NULL;

COMMIT;
