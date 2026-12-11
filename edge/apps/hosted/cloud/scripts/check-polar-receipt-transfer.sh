#!/usr/bin/env bash
set -euo pipefail
umask 077
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
oracle="$PWD/../../../packages/oracles/src"
scripts="$PWD/scripts"
runtime="${BILLING_RUNTIME_CLOUD:-$PWD}"
legacy="${LEGACY_POLAR_ROOT:-$PWD/../../../..}"
fixture="$scripts/polar-receipt-transfer-fixture.py"
export BILLING_RUNTIME_CLOUD="$runtime" BILLING_POLAR_ENVIRONMENT=production BILLING_POLAR_ORGANIZATION_ID=fixture
export POLAR_LITE_PRODUCT_ID=0 POLAR_LITE_ANNUAL_PRODUCT_ID=1 POLAR_FULL_PRODUCT_ID=2 POLAR_FULL_ANNUAL_PRODUCT_ID=3
export POLAR_PRODUCT_ID=4 POLAR_HANDOFF_ORGANIZATION_ID=fixture
export BILLING_WRITERS_FENCED_AT=2024-01-01T00:00:01.000Z
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
AUTH_ARCHIVE_KEY="$(openssl rand -hex 32)"
export AUTH_ARCHIVE_KEY
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
(cd "$runtime" && bun src/migrate.ts >/dev/null)
cd "$TEST_PG_SOCKET"
export BILLING_FENCED_POLAR_RECEIPT="$PWD/fence.json" BILLING_ROLLBACK_ROSTER="$PWD/roster.sqlite"
cli() { bun "$oracle/$1.ts" "${@:2}"; }
replay() { cli replay-alert-state alert.enc auth.enc "$1" billing.enc polar.enc; }
refuses() {
  if "$@" >refused.log 2>&1; then
    echo "Expected refusal at line ${BASH_LINENO[0]} for $*" >&2
    exit 1
  fi
}
sql() { "${db[@]}" -c "$1"; }
python3 "$fixture" source "$oracle" "$legacy"
cp source.sqlite recovery.sqlite
sha256sum source.sqlite >source.sha
cli capture-auth source.sqlite auth.enc >/dev/null
cli import-auth auth.enc >/dev/null
cli capture-alert-state source.sqlite alert.enc >/dev/null
cli import-alert-state alert.enc >/dev/null
python3 "$fixture" receipt source.sqlite source 2024-01-01T00:00:02.000Z >fence.json
cli capture-billing-state source.sqlite billing.enc >/dev/null
cli import-billing-state billing.enc >/dev/null
bun "$runtime/../../../packages/oracles/src/import-polar-reconciliation.ts" fence.json >/dev/null

# Refuse unresolved dispatch, a different physical backup and missing membership in the Polar census.
cp source.sqlite uncertain.sqlite
cp source.sqlite other-backup.sqlite
python3 - <<'PY'
import sqlite3
with sqlite3.connect("uncertain.sqlite") as db:
    db.execute("UPDATE polar_admission_effect SET status='uncertain'")
with sqlite3.connect("other-backup.sqlite") as db:
    db.execute("CREATE TABLE unrelated(id INTEGER)")
PY
refuses cli capture-polar-ledger uncertain.sqlite refused.enc
test ! -e refused.enc
cli capture-polar-ledger other-backup.sqlite other.enc >/dev/null
refuses cli import-polar-ledger other.enc
cli capture-polar-ledger source.sqlite polar.enc >captured.json
sql "UPDATE billing.polar_customer SET customer_id='someone-else' WHERE user_id='member'"
refuses cli import-polar-ledger polar.enc
test "$(sql 'SELECT count(*) FROM billing.polar_legacy_record')" = 0
sql "UPDATE billing.polar_customer SET customer_id='customer' WHERE user_id='member'"
cli import-polar-ledger polar.enc >imported.json
cli import-polar-ledger polar.enc >imported-again.json
cmp captured.json imported.json
cmp imported.json imported-again.json
test "$(sql 'SELECT count(*) FROM billing.checkout_origin')" = 1
test "$(sql "SELECT to_char(state_at AT TIME ZONE 'UTC','SS.US') FROM billing.polar_customer WHERE user_id='member'")" = 00.100001
refuses cli replay-alert-state alert.enc auth.enc recovery.sqlite billing.enc
cmp source.sqlite recovery.sqlite

# The grant and transitions are synthetic. No endpoint or external-effect dispatcher is installed.
"${db[@]}" <<'SQL'
INSERT INTO billing.polar_legacy_grant(grant_id,environment,organization_id,legacy_generation,read_end,snapshot_digest)
  SELECT '732e020a-5e66-4fb7-a080-315000000001',environment,organization_id,legacy_generation,
     '2024-01-01T00:00:01.000000Z',snapshot_digest FROM billing.polar_admission_base;
UPDATE billing.polar_writer w SET revision=2,mode='candidate',grant_id=g.grant_id,environment=g.environment,
    organization_id=g.organization_id,candidate_generation=b.polar_generation,legacy_generation=g.legacy_generation,
    read_end=g.read_end,snapshot_digest=g.snapshot_digest FROM billing.polar_legacy_grant g,billing.polar_admission_base b;
SQL
"${db[@]}" -f "$scripts/polar-receipt-transfer-events.sql"
cli capture-billing-rollback-roster "$BILLING_ROLLBACK_ROSTER" >/dev/null
export BILLING_WRITERS_FENCED_AT=2024-01-01T00:00:04.000Z
python3 "$fixture" receipt "$BILLING_ROLLBACK_ROSTER" rollback 2024-01-01T00:00:05.000Z >fence.json
sql "INSERT INTO billing.polar_settlement SELECT delivery_id,kind,CASE WHEN kind='conversion' THEN 'disabled' ELSE 'confirmed' END,repeat('e',64) FROM billing.polar_effect WHERE kind <> 'conversion'"
sql "UPDATE billing.polar_writer SET revision=3,mode='fenced'"
refuses replay recovery.sqlite
sql "INSERT INTO billing.polar_settlement VALUES ('create','conversion','disabled',repeat('e',64))"
sql "UPDATE billing.polar_writer SET mode='candidate'"
refuses replay recovery.sqlite
sql "UPDATE billing.polar_writer SET mode='fenced',grant_id=NULL"
refuses replay recovery.sqlite
sql "UPDATE billing.polar_writer SET grant_id='732e020a-5e66-4fb7-a080-315000000001'"
cmp source.sqlite recovery.sqlite

# A fresh envelope must describe the exact new owner image and current products and subscriptions.
cp fence.json good-fence.json
python3 "$fixture" receipt source.sqlite rollback 2024-01-01T00:00:05.000Z >fence.json
refuses replay recovery.sqlite
python3 "$fixture" receipt "$BILLING_ROLLBACK_ROSTER" source 2024-01-01T00:00:05.000Z >fence.json
refuses replay recovery.sqlite
python3 "$fixture" receipt "$BILLING_ROLLBACK_ROSTER" inactive-new 2024-01-01T00:00:05.000Z >fence.json
refuses replay recovery.sqlite
cp good-fence.json fence.json
sql "UPDATE billing.polar_delivery SET event=jsonb_set(event,'{productIds}','[\"0\"]') WHERE delivery_id='alias'"
refuses replay recovery.sqlite
sql "UPDATE billing.polar_delivery SET event=jsonb_set(event,'{productIds}','[\"2\"]') WHERE delivery_id='alias'"
sql "UPDATE billing.polar_delivery SET legacy_canonical_delivery_id='missing' WHERE delivery_id='alias'"
refuses replay recovery.sqlite
sql "UPDATE billing.polar_delivery SET legacy_canonical_delivery_id='legacy' WHERE delivery_id='alias'"
# Before the sequence migration, two deliveries for one owner at the same instant have no provable order.
sql "UPDATE billing.polar_delivery SET accepted_sequence=NULL,canonical_delivery_id=NULL WHERE delivery_id IN ('create','snapshot')"
refuses replay recovery.sqlite
sql "UPDATE billing.polar_delivery SET accepted_sequence=CASE WHEN delivery_id='create' THEN 2 ELSE 3 END,canonical_delivery_id=delivery_id WHERE delivery_id IN ('create','snapshot')"
cmp source.sqlite recovery.sqlite

# A conflict after the admission bindings were cleared must roll back the whole SQLite transaction.
cp source.sqlite diverged.sqlite
python3 - <<'PY'
import sqlite3
with sqlite3.connect("diverged.sqlite") as db:
    db.execute("UPDATE user SET terms_version='unrelated' WHERE id='member'")
PY
sha256sum diverged.sqlite >diverged.sha
refuses replay diverged.sqlite
sha256sum --check --status diverged.sha
test "$(sql 'SELECT count(*) FROM billing.polar_rollback_release')" = 0

# A matching trigger name alone cannot authorize arbitrary writes during recovery.
cp source.sqlite unknown-trigger.sqlite
python3 - <<'PY'
import sqlite3
with sqlite3.connect("unknown-trigger.sqlite") as db:
    db.executescript("""DROP TRIGGER polar_admission_signup;
        CREATE TRIGGER polar_admission_signup AFTER INSERT ON user
        BEGIN SELECT 1; END;""")
PY
sha256sum unknown-trigger.sqlite >unknown-trigger.sha
refuses replay unknown-trigger.sqlite
grep -q 'An unreviewed SQLite trigger' refused.log
sha256sum --check --status unknown-trigger.sha
test "$(sql 'SELECT count(*) FROM billing.polar_rollback_release')" = 0

# A failed PG proof publication leaves a fully recovered but fenced SQLite image. Retry must publish the same proof.
sql "ALTER TABLE billing.polar_rollback_release ADD CONSTRAINT fixture_no_release CHECK (false)"
refuses replay recovery.sqlite
test "$(sql 'SELECT count(*) FROM billing.polar_rollback_release')" = 0
python3 - <<'PY'
import sqlite3
with sqlite3.connect("file:recovery.sqlite?mode=ro",uri=True) as db:
    assert db.execute("SELECT mode FROM polar_admission_generation").fetchone() == ("fenced",)
    assert db.execute("SELECT count(*) FROM jyi_polar_replay").fetchone() == (1,)
    assert db.execute("SELECT count(*) FROM polar_admission_delivery").fetchone() == (5,)
PY
sql "ALTER TABLE billing.polar_rollback_release DROP CONSTRAINT fixture_no_release"
replay recovery.sqlite >first.json
replay recovery.sqlite >retry.json
sql 'SELECT row_to_json(r) FROM billing.polar_rollback_release r' >release.json
python3 "$fixture" judge
sha256sum recovery.sqlite >recovered.sha
python3 "$fixture" receipt "$BILLING_ROLLBACK_ROSTER" rollback 2024-01-01T00:00:06.000Z >fence.json
refuses replay recovery.sqlite
sha256sum --check --status recovered.sha
test "$(sql 'SELECT count(*) FROM billing.polar_rollback_release')" = 1

# A later candidate ownership cycle can add another verified alias at the next fenced revision.
sql "UPDATE billing.polar_writer SET mode='candidate',revision=4"
"${db[@]}" <<'SQL'
INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome,received_at,canonical_delivery_id)
  SELECT 'later',digest,jsonb_set(event,'{deliveryId}','"later"'),'repeated',
    '2024-01-01 00:00:05.100001+00','snapshot' FROM billing.polar_delivery WHERE delivery_id='snapshot';
UPDATE billing.polar_writer SET mode='fenced',revision=5;
SQL
replay recovery.sqlite >later.json
replay recovery.sqlite >later-retry.json
test "$(sql 'SELECT count(*) FROM billing.polar_rollback_release')" = 2
sql 'SELECT row_to_json(r) FROM billing.polar_rollback_release r WHERE writer_revision=5' >later-release.json
python3 "$fixture" later
sha256sum --check --status source.sha

if [[ ${1:-} = --readback ]]; then
  bash "$scripts/check-account-restore.sh" "$oracle" "$PWD/recovery.sqlite"
fi
