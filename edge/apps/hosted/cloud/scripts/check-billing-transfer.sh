#!/usr/bin/env bash
set -euo pipefail
umask 077
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
oracle="$PWD/../../../packages/oracles/src"
fixture="$PWD/scripts/billing-transfer-receipt.py"
export BILLING_POLAR_ENVIRONMENT=sandbox BILLING_POLAR_ORGANIZATION_ID=fixture
export POLAR_LITE_PRODUCT_ID=0 POLAR_LITE_ANNUAL_PRODUCT_ID=1 POLAR_FULL_PRODUCT_ID=2 POLAR_FULL_ANNUAL_PRODUCT_ID=3
unset POLAR_PRODUCT_ID
export BILLING_WRITERS_FENCED_AT=1970-01-01T00:00:01.000Z
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
AUTH_ARCHIVE_KEY="$(openssl rand -hex 32)"
export AUTH_ARCHIVE_KEY
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
(cd "${BILLING_RUNTIME_CLOUD:-$PWD}" && bun src/migrate.ts >/dev/null)
test "$("${db[@]}" -c "SELECT to_regclass('billing.operation_event') IS NOT NULL")" = t
cd "$TEST_PG_SOCKET"
capture() { bun "$oracle/capture-billing-state.ts" "$1" "$2"; }
import_billing() { bun "$oracle/import-billing-state.ts" "$1"; }
replay() { bun "$oracle/replay-alert-state.ts" alert.enc auth.enc "$1" billing.enc; }
refuses() {
  if "$@" >refused.log 2>&1; then echo "Unexpected billing transfer success." >&2; exit 1; fi
}
python3 - "$oracle" <<'PY'
import pathlib,sqlite3,sys
root=pathlib.Path(sys.argv[1])
with sqlite3.connect('source.sqlite') as db:
    for domain in ('auth','alert','billing'):
        db.executescript((root/(domain+'-transfer')/'fixtures/legacy.sql').read_text())
    db.executescript("""
    INSERT INTO user(id,name,email,created_at,updated_at) VALUES
      ('keep','Keep','keep@example.invalid',1000,2000),('gone','Gone','gone@example.invalid',1000,2000);
    INSERT INTO billing_operation VALUES
      ('keep','checkout_open',NULL,1234),('gone','checkout_completed',NULL,1796054376456);
    INSERT INTO saved_search(id,user_id,name,query,filters,created_at,updated_at) VALUES('s','gone','Old','ford','{}',1000,2000);
    """)
PY
cp source.sqlite recovery.sqlite
sha256sum source.sqlite >source.sha
bun "$oracle/capture-auth.ts" source.sqlite auth.enc >/dev/null
bun "$oracle/import-auth.ts" auth.enc >/dev/null
bun "$oracle/capture-alert-state.ts" source.sqlite alert.enc >/dev/null
bun "$oracle/import-alert-state.ts" alert.enc >/dev/null
cp source.sqlite different.sqlite
python3 - <<'PY'
import sqlite3
with sqlite3.connect('different.sqlite') as db: db.execute("UPDATE user SET terms_version='later' WHERE id='keep'")
PY
export BILLING_FENCED_POLAR_RECEIPT="$PWD/fence.json"
python3 "$fixture" different.sqlite fenced 1970-01-01T00:00:03.000Z >fence.json
capture different.sqlite different.enc >/dev/null
refuses import_billing different.enc
test "$("${db[@]}" -c "SELECT count(*) FROM billing.billing_operation")" = 0
python3 "$fixture" source.sqlite observation 1970-01-01T00:00:03.000Z >fence.json
refuses capture source.sqlite rejected.enc
python3 "$fixture" source.sqlite fenced 1970-01-01T00:00:01.000Z >fence.json
refuses capture source.sqlite rejected.enc
python3 "$fixture" source.sqlite fenced 1970-01-01T00:00:03.000Z >fence.json
BILLING_POLAR_ENVIRONMENT=production refuses capture source.sqlite rejected.enc
BILLING_WRITERS_FENCED_AT=1970-01-01T00:00:04.000Z refuses capture source.sqlite rejected.enc
cp source.sqlite other-backup.sqlite
python3 - <<'PYTHON'
import sqlite3
with sqlite3.connect("other-backup.sqlite") as db: db.execute("CREATE TABLE unrelated(id INTEGER)")
PYTHON
refuses capture other-backup.sqlite rejected.enc
test ! -e rejected.enc
capture source.sqlite billing.enc >source.json
import_billing billing.enc >pg.json
import_billing billing.enc >pg-repeat.json
cmp source.json pg.json
cmp pg.json pg-repeat.json
refuses bun "$oracle/replay-alert-state.ts" alert.enc auth.enc recovery.sqlite
refuses bun "$oracle/replay-auth.ts" auth.enc recovery.sqlite
"${db[@]}" <<'SQL'
BEGIN;
INSERT INTO auth."user"(id,name,email) VALUES ('new','New','new@example.invalid');
DELETE FROM auth."user" WHERE id='gone';
INSERT INTO billing.billing_operation VALUES ('new','checkout_open',NULL,timestamptz 'epoch'+interval '1796054376789 milliseconds');
UPDATE billing.billing_operation SET state='checkout_claimed',token='fixture' WHERE user_id='keep';
COMMIT;
SQL
refuses replay recovery.sqlite
cmp source.sqlite recovery.sqlite
"${db[@]}" <<'SQL'
UPDATE billing.billing_operation SET state='checkout_completed',token=NULL,expires_at=timestamptz 'epoch'+interval '1796054376999 milliseconds' WHERE user_id='keep';
UPDATE billing.billing_operation SET state='checkout_completed' WHERE user_id='new';
SQL
cp recovery.sqlite diverged.sqlite
python3 - <<'PY'
import sqlite3
with sqlite3.connect('diverged.sqlite') as db: db.execute("UPDATE billing_operation SET expires_at=1 WHERE user_id='keep'")
PY
sha256sum diverged.sqlite >diverged.sha
refuses replay diverged.sqlite
sha256sum --check --status diverged.sha
refuses import_billing billing.enc
replay recovery.sqlite >first.json
replay recovery.sqlite >retry.json
"${db[@]}" <<'SQL'
BEGIN;
DELETE FROM billing.billing_operation WHERE user_id='keep';
UPDATE auth."user" SET terms_version='fixture' WHERE id='new';
UPDATE billing.billing_operation SET state='checkout_open',expires_at=timestamptz 'epoch'+interval '2200 milliseconds' WHERE user_id='new';
COMMIT;
SQL
export BILLING_ROLLBACK_ROSTER="$PWD/rollback.sqlite"
export BILLING_WRITERS_FENCED_AT=1970-01-01T00:00:03.500Z
bun "$oracle/capture-billing-rollback-roster.ts" "$BILLING_ROLLBACK_ROSTER" >roster.json
refuses replay recovery.sqlite
python3 "$fixture" "$BILLING_ROLLBACK_ROSTER" fenced 1970-01-01T00:00:04.000Z >fence.json
replay recovery.sqlite >next.json
replay recovery.sqlite >next-retry.json
python3 - <<'PY'
import json,sqlite3
def receipt(name):
    with open(name+'.json') as f: return json.load(f)
first,retry,later,again=map(receipt,('first','retry','next','next-retry'))
assert receipt('source')['table']['count']==2
assert first['billing']['applied']==5 and first['billing']['table']['count']==2
assert first['authChanges']==2 and first['applied']==1
assert later['billing']['applied']==2 and later['billing']['table']['count']==1
assert later['authChanges']==1 and later['applied']==0
for batch,repeat in ((first,retry),(later,again)):
    assert repeat['applied']==repeat['authChanges']==repeat['billing']['applied']==0
    assert batch['billing']['table']==repeat['billing']['table']
with sqlite3.connect('recovery.sqlite') as db:
    assert db.execute("SELECT * FROM billing_operation").fetchall()==[('new','checkout_open',None,2200)]
    assert db.execute("SELECT terms_version FROM user WHERE id='new'").fetchone()==('fixture',)
    assert not db.execute("SELECT 1 FROM saved_search").fetchone()
    assert not db.execute("PRAGMA foreign_key_check").fetchone()
print(json.dumps({'source':receipt('source'),'first':first['billing'],'second':later['billing'],'retryChanges':[retry['billing']['applied'],again['billing']['applied']]}))
PY
sha256sum --check --status source.sha
