#!/usr/bin/env bash
set -euo pipefail
umask 077
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
cloud="$PWD"
oracle="$cloud/../../../packages/oracles"
schema_cloud="${ALERT_RUNTIME_CLOUD:-$cloud}"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
AUTH_ARCHIVE_KEY="$(openssl rand -hex 32)"
export AUTH_ARCHIVE_KEY
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
(cd "$schema_cloud" && bun src/migrate.ts >/dev/null)
test "$("${db[@]}" -c "SELECT to_regclass('alerts.search_publication') IS NOT NULL")" = t
source_db="$TEST_PG_SOCKET/source.sqlite"
recovery="$TEST_PG_SOCKET/recovery.sqlite"
auth="$TEST_PG_SOCKET/auth.enc"
alert="$TEST_PG_SOCKET/alert.enc"
capture() { bun "$oracle/src/capture-alert-state.ts" "$1" "$2"; }
replay() { bun "$oracle/src/replay-alert-state.ts" "$alert" "$auth" "$1"; }
refuses() { if "$@" >"$TEST_PG_SOCKET/refused" 2>&1; then echo 'Unexpected handoff success.' >&2; exit 1; fi; }
python3 - "$source_db" "$oracle/src" <<'PY'
import sqlite3,pathlib,sys
with sqlite3.connect(sys.argv[1]) as db:
    root=pathlib.Path(sys.argv[2])
    for file in ('auth-transfer','alert-transfer'):
        db.executescript((root/file/'fixtures/legacy.sql').read_text())
    db.executescript("""
    PRAGMA foreign_keys=ON;
    INSERT INTO user(id,name,email,created_at,updated_at) VALUES('u','Fixture','fixture@example.invalid',1000,2000),('gone','Old','old@example.invalid',1000,2000);
    INSERT INTO ingestion_run(id,source,status,stage,started_at,last_progress_at,publication_sequence,commit_started_at,search_published_at,released_at) VALUES
    ('legacy','fixture','success','released',1000,1999,11,1000,1999,1999);
    INSERT INTO ingestion_projector_checkpoint(name,kind,last_processed_change_id,updated_at) VALUES ('search-projector','outbox',7,1999);
    INSERT INTO vehicle_change_v2(id,run_id,vin,change_type,payload_version,created_at) VALUES (7,'legacy','fixture','delete',1,1000);
    INSERT INTO vehicle_change_v2(id,run_id,vin,change_type,payload_version,created_at) VALUES (9,'legacy','retired-fixture','delete',1,1000);
    DELETE FROM vehicle_change_v2 WHERE id=9;
    INSERT INTO saved_search(id,user_id,name,query,filters,created_at,updated_at,email_alerts_enabled,last_checked_at,email_start_sequence,last_matched_publication_sequence)
    VALUES ('s','u','Fixture','volvo','{"makes":["Volvo"]}',123,456,1,1999,9,11),('d','gone','Old','','{}',123,456,0,NULL,0,0);
    INSERT INTO search_alert_check(id,day,status,checked_through,search_cursor,started_at,last_progress_at) VALUES('check','2026-11-30','running',1999,'s',2000,2001);
    INSERT INTO search_notification_intent(id,run_id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload,status,created_at)
      VALUES ('legacy-intent','legacy',NULL,10,'s','u','email',1,1,'{"fixture":"legacy"}','delivered',123),
      ('check-intent',NULL,'check',11,'s','u','email',1,1,'{"fixture":"check"}','pending',456),
      ('cascade-intent','legacy',NULL,9,'d','gone','discord',1,1,'{}','delivered',2000);
    INSERT INTO search_notification_delivery VALUES ('u','email',1999),('gone','discord',2000);
    """)
PY
cp "$source_db" "$recovery"
sha256sum "$source_db" >"$TEST_PG_SOCKET/original.sha"
bun "$oracle/src/capture-auth.ts" "$source_db" "$auth" >/dev/null
bun "$oracle/src/import-auth.ts" "$auth" >/dev/null
capture "$source_db" "$alert" >"$TEST_PG_SOCKET/source.json"
bun "$oracle/src/import-alert-state.ts" "$alert" >"$TEST_PG_SOCKET/pg.json"
bun "$oracle/src/import-alert-state.ts" "$alert" >"$TEST_PG_SOCKET/pg-repeat.json"
cmp "$TEST_PG_SOCKET/source.json" "$TEST_PG_SOCKET/pg.json"
cmp "$TEST_PG_SOCKET/pg.json" "$TEST_PG_SOCKET/pg-repeat.json"

cp "$source_db" "$TEST_PG_SOCKET/inflight.sqlite"
python3 - "$TEST_PG_SOCKET/inflight.sqlite" <<'PY'
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as c:
    c.execute("UPDATE search_notification_intent SET status='sending',claim_token='fixture' WHERE id='check-intent'")
PY
refuses capture "$TEST_PG_SOCKET/inflight.sqlite" "$TEST_PG_SOCKET/rejected.enc"
test ! -e "$TEST_PG_SOCKET/rejected.enc"
cp "$source_db" "$TEST_PG_SOCKET/lag.sqlite"
python3 - "$TEST_PG_SOCKET/lag.sqlite" <<'PYTHON'
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as c:
    c.execute("UPDATE ingestion_projector_checkpoint SET last_processed_change_id=6 WHERE name='search-projector'")
PYTHON
refuses capture "$TEST_PG_SOCKET/lag.sqlite" "$TEST_PG_SOCKET/lag.enc"
test ! -e "$TEST_PG_SOCKET/lag.enc"

"${db[@]}" <<'SQL'
INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES ('fixture','one','Test','Dayton','OH',1);
BEGIN;
INSERT INTO inventory.crawl_publication(source,yard,day,started_at,committed_at,digest,accepted,observed) VALUES ('fixture','one','2026-11-30',2001,3000,repeat('a',64),1,1);
ROLLBACK;
INSERT INTO inventory.crawl_publication(source,yard,day,started_at,committed_at,digest,accepted,observed) VALUES ('fixture','one','2026-11-30',2001,3000,repeat('a',64),1,1);
BEGIN;
INSERT INTO auth."user"(id,name,email) VALUES ('new','New','new@example.invalid');
INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,email_start_sequence) VALUES ('n','new','New','saab','{}',true,alerts.current_publication_sequence());
UPDATE alerts.saved_search SET email_config_version=email_config_version+1,email_alerts_enabled=false WHERE id='s';
UPDATE alerts.search_alert_check SET status='complete',completed_at=timestamptz 'epoch'+interval '3001 milliseconds' WHERE id='check';
UPDATE alerts.search_notification_intent SET status='delivered',delivered_at=timestamptz 'epoch'+interval '3001 milliseconds' WHERE id='check-intent';
UPDATE alerts.search_notification_delivery SET delivered_at=timestamptz 'epoch'+interval '3001 milliseconds' WHERE user_id='u';
DELETE FROM auth."user" WHERE id='gone';
COMMIT;
SQL
test "$("${db[@]}" -c 'SELECT alerts.current_publication_sequence()')" = 12
refuses bun "$oracle/src/import-alert-state.ts" "$alert"
cp "$recovery" "$TEST_PG_SOCKET/diverged.sqlite"
python3 - "$TEST_PG_SOCKET/diverged.sqlite" <<'PY'
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as c: c.execute("UPDATE saved_search SET name='conflict' WHERE id='s'")
PY
sha256sum "$TEST_PG_SOCKET/diverged.sqlite" >"$TEST_PG_SOCKET/prior.sha"
refuses replay "$TEST_PG_SOCKET/diverged.sqlite"
sha256sum --check --status "$TEST_PG_SOCKET/prior.sha"
replay "$recovery" >"$TEST_PG_SOCKET/replayed.json"
replay "$recovery" >"$TEST_PG_SOCKET/retry.json"
python3 - "$TEST_PG_SOCKET" <<'PY'
import json,sqlite3,pathlib,sys
p=pathlib.Path(sys.argv[1])
r=json.loads((p/'replayed.json').read_text()); retry=json.loads((p/'retry.json').read_text())
assert r['horizon']=={'publication':12,'projected':7,'allocated':9}
assert r['publicationReceipts']==1 and r['applied']==8 and r['authChanges']==2, r
assert retry['applied']==retry['authChanges']==retry['publicationReceipts']==0
assert r['tables']==retry['tables']
with sqlite3.connect(p/'recovery.sqlite') as c:
    assert c.execute("SELECT status,payload FROM search_notification_intent WHERE id='check-intent'").fetchone()==('delivered','{"fixture":"check"}')
    assert c.execute("SELECT run_id FROM search_notification_intent WHERE id='legacy-intent'").fetchone()==('legacy',)
    assert c.execute("SELECT last_checked_at,email_config_version FROM saved_search WHERE id='s'").fetchone()==(1999,2)
    assert c.execute("SELECT email_start_sequence FROM saved_search WHERE id='n'").fetchone()==(12,)
    assert c.execute("SELECT checked_through,search_cursor FROM search_alert_check WHERE id='check'").fetchone()==(1999,'s')
    assert c.execute("SELECT delivered_at FROM search_notification_delivery WHERE user_id='u'").fetchone()==(3001,)
    assert not c.execute('PRAGMA foreign_key_check').fetchone()
print(json.dumps(r))
PY
"${db[@]}" <<'SQL'
BEGIN;
INSERT INTO inventory.crawl_publication(source,yard,day,started_at,committed_at,digest,accepted,observed) VALUES ('fixture','one','2026-12-01',3001,4000,repeat('b',64),1,1);
INSERT INTO alerts.search_alert_check(id,day,status,checked_through,search_cursor,started_at,last_progress_at) VALUES
  ('next','2026-12-01','running',timestamptz 'epoch'+interval '3999 milliseconds','n',now(),now());
INSERT INTO alerts.search_notification_intent(id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload,status)
  VALUES('new-check-intent','next',alerts.current_publication_sequence(),'n','new','email',1,1,'{"fixture":"next"}','pending');
COMMIT;
SQL
replay "$recovery" >"$TEST_PG_SOCKET/followup.json"
replay "$recovery" >"$TEST_PG_SOCKET/followup-retry.json"
python3 - "$TEST_PG_SOCKET" <<'PYTHON'
import json,sqlite3,pathlib,sys
p=pathlib.Path(sys.argv[1])
last=json.loads((p/'followup.json').read_text()); replay=json.loads((p/'followup-retry.json').read_text())
assert last['applied']==2 and last['authChanges']==0 and last['publicationReceipts']==1
assert last['horizon']=={'publication':13,'projected':7,'allocated':9}
assert replay['applied']==replay['authChanges']==replay['publicationReceipts']==0
with sqlite3.connect(p/'recovery.sqlite') as db:
    assert db.execute("SELECT coalesce(max(publication_sequence),0)+1 FROM ingestion_run").fetchone()==(14,)
    assert db.execute("SELECT publication_sequence,alert_check_id FROM search_notification_intent WHERE id='new-check-intent'").fetchone()==(13,'next')
    assert db.execute("SELECT checked_through,search_cursor FROM search_alert_check WHERE id='next'").fetchone()==(3999,'n')
    assert not db.execute("PRAGMA foreign_key_check").fetchone()
print(json.dumps({'second_batch':last,'retry_applied':replay['applied'],'next_legacy_publication':14}))
PYTHON
sha256sum --check --status "$TEST_PG_SOCKET/original.sha"
