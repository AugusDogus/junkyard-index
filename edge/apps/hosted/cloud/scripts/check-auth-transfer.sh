#!/usr/bin/env bash
set -euo pipefail
umask 077
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
AUTH_ARCHIVE_KEY="$(openssl rand -hex 32)"
export AUTH_ARCHIVE_KEY
cloud="$PWD"
oracle="$cloud/../../../packages/oracles"
legacy="$cloud/../../../../scripts/rewrite/auth-transfer-session.ts"
data="$TEST_PG_SOCKET/legacy.sqlite"
archive="$TEST_PG_SOCKET/baseline.enc"
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
sql_scalar() { "${db[@]}" -c "$1"; }
refuses() {
  if "$@" >"$TEST_PG_SOCKET/refusal" 2>&1; then
    echo "Transfer accepted a conflicting operation." >&2
    exit 1
  fi
}
sql_live() { bun "$cloud/scripts/verify-transferred-session.ts" "$1"; }
capture() { bun "$oracle/src/capture-auth.ts" "$1" "$2"; }
import_copy() { bun "$oracle/src/import-auth.ts" "$archive"; }
replay() { bun "$oracle/src/replay-auth.ts" "$archive" "$1"; }

bun src/migrate.ts >/dev/null
bun "$legacy" create
bun "$legacy" present
# The fixture is closed, checkpointed and uses a rollback journal. Keep the
# fenced original byte-for-byte while replaying into a separate recovery image.
test ! -e "$data-wal"
cp "$data" "$TEST_PG_SOCKET/fenced.sqlite"
sha256sum "$TEST_PG_SOCKET/fenced.sqlite" >"$TEST_PG_SOCKET/fenced.sha256"
capture "$TEST_PG_SOCKET/fenced.sqlite" "$archive" >"$TEST_PG_SOCKET/source.json"

# A broken FK fails after earlier parent records have been inserted.
cp "$data" "$TEST_PG_SOCKET/orphan.sqlite"
python3 - "$TEST_PG_SOCKET/orphan.sqlite" <<'PY'
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("UPDATE session SET user_id='absent' WHERE id='retired-session'")
PY
capture "$TEST_PG_SOCKET/orphan.sqlite" "$TEST_PG_SOCKET/orphan.enc" >/dev/null
refuses bun "$oracle/src/import-auth.ts" "$TEST_PG_SOCKET/orphan.enc"
test "$(sql_scalar 'SELECT (SELECT count(*) FROM auth."user")+(SELECT count(*) FROM auth.account)+(SELECT count(*) FROM auth.session)+(SELECT count(*) FROM auth.verification)')" = 0
test "$(sql_scalar "SELECT to_regnamespace('auth_transfer') IS NULL")" = t

import_copy >"$TEST_PG_SOCKET/first.json"
import_copy >"$TEST_PG_SOCKET/repeat.json"
cmp "$TEST_PG_SOCKET/source.json" "$TEST_PG_SOCKET/first.json"
cmp "$TEST_PG_SOCKET/first.json" "$TEST_PG_SOCKET/repeat.json"
refuses bun "$oracle/src/import-auth.ts" "$TEST_PG_SOCKET/orphan.enc"
sql_live present
bun "$cloud/../../../../scripts/rewrite/check-auth-digests.ts" "$TEST_PG_SOCKET/first.json"
"${db[@]}" <<'SQL'
CREATE ROLE auth_fixture_writer;
GRANT USAGE ON SCHEMA auth TO auth_fixture_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO auth_fixture_writer;
SQL
refuses sql_scalar 'SET ROLE auth_fixture_writer; SELECT 1 FROM auth_transfer.event'

# Hold a real open transaction until Postgres confirms the second writer is
# waiting for its lock. The rows are different, so ordinary row locks do not suffice.
wait_for_activity() {
  local predicate="$1"
  for (( attempt=0; attempt<200; attempt++ )); do
    if [[ "$(sql_scalar "SELECT count(*) FROM pg_stat_activity WHERE $predicate")" == 1 ]]; then return 0; fi
    sleep 0.025
  done
  echo "Expected auth writer state was not observed in disposable Postgres." >&2
  return 1
}
mkfifo "$TEST_PG_SOCKET/first.in"
PGAPPNAME=jyi-transfer-first "${db[@]}" <"$TEST_PG_SOCKET/first.in" >"$TEST_PG_SOCKET/first-writer.log" &
first_writer=$!
exec 4>"$TEST_PG_SOCKET/first.in"
cat >&4 <<'SQL'
SET ROLE auth_fixture_writer;
BEGIN;
UPDATE auth.verification SET identifier='changed' WHERE id='pending';
SQL
wait_for_activity "application_name='jyi-transfer-first' AND state='idle in transaction' AND query LIKE 'UPDATE auth.verification%'"
PGAPPNAME=jyi-transfer-second "${db[@]}" -c "UPDATE auth.account SET scope='changed' WHERE id='retired-link'" >"$TEST_PG_SOCKET/second-writer.log" &
second_writer=$!
wait_for_activity "application_name='jyi-transfer-second' AND wait_event_type='Lock'"
cat >&4 <<'SQL'
INSERT INTO auth.verification(id,identifier,value,expires_at) VALUES ('other','second-fixture','v',now());
COMMIT;
SQL
exec 4>&-
wait "$first_writer" "$second_writer"
test "$(sql_scalar 'SELECT count(DISTINCT txn) FROM auth_transfer.event')" = 2
test "$(sql_scalar 'SELECT string_agg(relation,'\'','\'' ORDER BY ordinal) FROM auth_transfer.event')" = verification,verification,account

"${db[@]}" <<'SQL'
BEGIN;
INSERT INTO auth."user"(id,name,email) VALUES ('new','New','new@example.invalid');
INSERT INTO auth.account(id,account_id,provider_id,user_id,updated_at) VALUES ('new-account','new','credential','new',now());
INSERT INTO auth.session(id,user_id,token,expires_at,updated_at) VALUES ('new-session','new','new-synthetic-token',now()+interval '1 day',now());
SET LOCAL extra_float_digits=-3;
UPDATE auth."user" SET terms_accepted_at=timestamptz '2026-01-01 00:00:00.321+00', location_lat=47.125000000000036 WHERE email='fixture@example.invalid';
DELETE FROM auth.verification WHERE id='pending';
DELETE FROM auth."user" WHERE id='retired';
COMMIT;
BEGIN;
DELETE FROM auth.session WHERE user_id='new';
ROLLBACK;
SQL
refuses sql_scalar 'TRUNCATE auth.verification'
test "$(sql_scalar 'SELECT count(*) FROM auth_transfer.event')" = 11
refuses import_copy
sql_live present

# Other transfer owners must settle their dependent records first. Earlier
# replayed events and markers roll back when a later delete would cross scope.
cp "$data" "$TEST_PG_SOCKET/conflict.sqlite"
python3 - "$TEST_PG_SOCKET/conflict.sqlite" <<'PY'
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("CREATE TABLE related_owner(id TEXT REFERENCES user(id) ON DELETE CASCADE)")
    db.execute("INSERT INTO related_owner VALUES ('retired')")
PY
refuses replay "$TEST_PG_SOCKET/conflict.sqlite"
capture "$TEST_PG_SOCKET/conflict.sqlite" "$TEST_PG_SOCKET/after-refusal.enc" >"$TEST_PG_SOCKET/after-refusal.json"
cmp "$TEST_PG_SOCKET/source.json" "$TEST_PG_SOCKET/after-refusal.json"
python3 - "$TEST_PG_SOCKET/conflict.sqlite" <<'PY'
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute("SELECT count(*) FROM related_owner").fetchone()[0] == 1
    assert not db.execute("SELECT 1 FROM sqlite_schema WHERE name='jyi_auth_replay'").fetchone()
PY

replay "$data" >"$TEST_PG_SOCKET/replay.json"
bun "$legacy" present
replay "$data" >"$TEST_PG_SOCKET/retried.json"
sql_scalar 'DELETE FROM auth.session WHERE user_id=(SELECT id FROM auth."user" WHERE email='\''fixture@example.invalid'\'')'
sql_live revoked
replay "$data" >"$TEST_PG_SOCKET/revoked.json"
bun "$legacy" revoked
bun "$cloud/../../../../scripts/rewrite/check-auth-digests.ts" "$TEST_PG_SOCKET/revoked.json"
capture "$data" "$TEST_PG_SOCKET/final.enc" >"$TEST_PG_SOCKET/final.json"
sha256sum --check --status "$TEST_PG_SOCKET/fenced.sha256"

python3 - "$TEST_PG_SOCKET" <<'PY'
import json,pathlib,sys
root=pathlib.Path(sys.argv[1])
def load(name):
    return json.loads((root/(name+'.json')).read_text())
first,retry,last=map(load,('replay','retried','revoked'))
assert first['applied']==11 and retry['applied']==0 and last['applied']==1
assert first['tables']==retry['tables'] and first['watermark']==retry['watermark']<last['watermark']
assert last['tables']==load('final')['tables'] and last['readback']==load('final')['generation']
print(json.dumps({'baseline':load('first')['tables'],'rollback':last['tables'],'initial_events':first['applied'],
                  'retry_events':retry['applied'],'later_revocation_events':last['applied'],'watermark':last['watermark']}))
PY
