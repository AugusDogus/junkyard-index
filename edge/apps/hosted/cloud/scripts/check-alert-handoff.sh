#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
bun src/migrate.ts >/dev/null
bun src/migrate.ts >/dev/null
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
"${db[@]}" <<'SQL'
INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES ('test','a','Fixture','Dayton','OH',1);
INSERT INTO inventory.crawl_publication VALUES ('test','a','2026-11-01',1,repeat('a',64),1,1,2);
DO $$ BEGIN
  IF alerts.current_publication_sequence() IS NOT NULL THEN RAISE EXCEPTION 'Unarmed cursor was visible'; END IF;
END $$;
INSERT INTO alerts.transfer_generation VALUES (true,'fixture','auth','digest',17,17,5,7);
BEGIN;
INSERT INTO inventory.crawl_publication VALUES ('test','a','2026-11-02',3,repeat('b',64),1,1,4);
ROLLBACK;
DO $$ BEGIN
  IF alerts.current_publication_sequence() <> 17 OR EXISTS(SELECT 1 FROM alerts.search_publication)
  THEN RAISE EXCEPTION 'Rolled-back inventory publication consumed an alert sequence'; END IF;
END $$;
INSERT INTO inventory.crawl_publication VALUES ('test','a','2026-11-02',3,repeat('b',64),1,1,4);
INSERT INTO inventory.crawl_publication VALUES ('test','a','2026-11-02',3,repeat('b',64),1,1,4) ON CONFLICT DO NOTHING;
INSERT INTO auth."user"(id,name,email) VALUES ('test','Test','test@example.invalid');
INSERT INTO alerts.search_notification_delivery VALUES ('test','email','2026-11-29T04:07:03.123Z');
UPDATE alerts.search_notification_delivery SET delivered_at='2026-11-30T02:01:04.321Z' WHERE user_id='test';
DELETE FROM auth."user" WHERE id='test';
DO $$ BEGIN
  IF alerts.current_publication_sequence() <> 18 OR (SELECT count(*) FROM alerts.search_publication) <> 1
  OR (SELECT count(*) FROM alerts.search_notification_delivery) <> 0
  OR to_regclass('alerts.transfer_event') IS NOT NULL
  THEN RAISE EXCEPTION 'Publication retry or delivery cleanup failed'; END IF;
END $$;
SQL
echo 'Verified the legacy floor, publication commit and rollback, retry, delivery updates and cascading deletion.'
