#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} != inside ]]; then
  : "${POLAR_HANDOFF_SQLD:?Set this to the verified local sqld binary.}"
  : "${LEGACY_POLAR_ROOT:?Set this to the legacy release checkout.}"
  : "${BILLING_RUNTIME_CLOUD:?Set this to the candidate release cloud directory.}"
  : "${TEST_PG_SOCKET:?Run inside with-test-postgres.sh.}"
  export SQLD="$POLAR_HANDOFF_SQLD" OLD="$LEGACY_POLAR_ROOT"
  export POLAR_CONTROL_ORACLES="$PWD/../../../packages/oracles" JOINED_TOOLS="$PWD/scripts"
  work=$(mktemp -d)
  cleanup_outer() { rm -rf -- "$work"; test ! -e "$work"; }
  trap cleanup_outer EXIT
  export JOINED_DIR="$work" PG_JOINED_USER
  PG_JOINED_USER=$(id -un)
  cd "$work"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 1 \
    -subj /CN=rehearsal.turso.io -addext subjectAltName=DNS:rehearsal.turso.io >/dev/null 2>&1
  cp /etc/hosts hosts
  echo '127.0.0.1 rehearsal.turso.io' >>hosts
  sed -E 's/^hosts:.*/hosts: files/' /etc/nsswitch.conf >nsswitch.conf
  export NODE_EXTRA_CA_CERTS="$PWD/cert.pem"
  unshare -Urnm bash "$JOINED_TOOLS/check-polar-signed-cutover.sh" inside
  exit
fi

ip link set lo up
cd "$JOINED_DIR"
mount --bind "$PWD/hosts" /etc/hosts
mount --bind "$PWD/nsswitch.conf" /etc/nsswitch.conf
getent hosts rehearsal.turso.io | grep -q '^127.0.0.1 '
test "$(ip -o link show | wc -l)" = 1
export TURSO_DATABASE_URL=https://rehearsal.turso.io TURSO_AUTH_TOKEN=joined-fixture
export POLAR_CONTROL_TURSO_ORIGIN=$TURSO_DATABASE_URL POLAR_CONTROL_TURSO_TOKEN_SHA256="$(printf %s "$TURSO_AUTH_TOKEN" | sha256sum | cut -d' ' -f1)"
export SKIP_ENV_VALIDATION=1 NODE_ENV=test BETTER_AUTH_SECRET=synthetic-authority-routing-only-12345 OAUTH_PROXY_SECRET=synthetic-auth-proxy-routing-only-1234 RESEND_API_KEY=re_synthetic POLAR_ACCESS_TOKEN=synthetic NEXT_PUBLIC_POSTHOG_KEY=synthetic NEXT_PUBLIC_DISCORD_CLIENT_ID=synthetic DISCORD_CLIENT_SECRET=synthetic
export NEXT_PUBLIC_POSTHOG_HOST=http://127.0.0.1:18488 POLAR_WEBHOOK_SECRET='whsec_test-only-UTF8-é'
export POLAR_FENCED_REPLAY_SIGNER="$POLAR_WEBHOOK_SECRET"
export BILLING_POLAR_ENVIRONMENT=production BILLING_POLAR_ORGANIZATION_ID=fixture
export POLAR_LITE_PRODUCT_ID=0 POLAR_LITE_ANNUAL_PRODUCT_ID=1 POLAR_FULL_PRODUCT_ID=2 POLAR_FULL_ANNUAL_PRODUCT_ID=3 POLAR_PRODUCT_ID=4 POLAR_HANDOFF_ORGANIZATION_ID=fixture
export PG_MIGRATION_URL="postgresql://$PG_JOINED_USER@localhost/postgres?host=$TEST_PG_SOCKET" PG_ADMISSION_READ_URL="postgresql://polar_reader@localhost/postgres?host=$TEST_PG_SOCKET"
export AUTH_ARCHIVE_KEY="$(openssl rand -hex 32)" BILLING_WRITERS_FENCED_AT=2024-01-01T00:00:01.000Z BILLING_FENCED_POLAR_RECEIPT="$PWD/fence.json" BILLING_ROLLBACK_ROSTER="$PWD/roster.sqlite"
oldpg() { "$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -U "$PG_JOINED_USER" -h "$TEST_PG_SOCKET" -d postgres -c "$1"; }
writer() { bun --no-env-file "$BILLING_RUNTIME_CLOUD/scripts/polar-writer.ts" "$@"; }
cli() { bun --no-env-file "$POLAR_CONTROL_ORACLES/src/$1.ts" "${@:2}"; }
q() { python3 -c "import json;print(json.load(open('$1'))['$2'])"; }
fixture="$POLAR_CONTROL_ORACLES/../../apps/hosted/cloud/scripts/polar-receipt-transfer-fixture.py"
timeutc() { date -u +'%Y-%m-%dT%H:%M:%S.%3NZ'; }
: >dispatch.log
bun --no-env-file run - <"$JOINED_TOOLS/polar-signed-cutover-proxy.fixture" >proxy.log 2>&1 &
proxy_pid=$!
sqld_pid=""
cleanup() { if [[ -n "$sqld_pid" ]]; then kill "$sqld_pid" 2>/dev/null || true; wait "$sqld_pid" || true; fi; kill "$proxy_pid" 2>/dev/null || true; wait "$proxy_pid" || true; }
trap cleanup EXIT
start_db(){
  "$SQLD" --no-welcome --http-listen-addr 127.0.0.1:18487 -d "$1" >sqld.log 2>&1 &
  sqld_pid=$!
  for _ in $(seq 1 100); do curl -fs http://127.0.0.1:18487/health >/dev/null && break; sleep .1; done
  curl -fs http://127.0.0.1:18487/health >/dev/null
  python3 - "$2" >restore.sql <<'PY'
import sqlite3,sys
with sqlite3.connect(f"file:{sys.argv[1]}?mode=ro",uri=True) as db:
    print("\n".join(db.iterdump()))
PY
  (cd "$OLD" && bun --no-env-file -e 'import {createClient} from "@libsql/client/web"; const db=createClient({url:process.env.TURSO_DATABASE_URL,authToken:process.env.TURSO_AUTH_TOKEN});await db.executeMultiple("PRAGMA foreign_keys=OFF;"+await Bun.file(process.env.JOINED_DIR+"/restore.sql").text());db.close()')
}
stop_db(){ kill "$sqld_pid"; wait "$sqld_pid" || true; sqld_pid=""; }
route(){
  (cd "$OLD" && { echo 'import {mock} from "bun:test"; import {createHmac} from "node:crypto"; import assert from "node:assert/strict";'; sed -n '/^const key =/,/^type Receiver =/{/^type Receiver =/!p;}' src/server/billing/polar-ingress.test.ts; cat "$JOINED_TOOLS/polar-signed-cutover-route.fixture"; } | JOINED_ID="$1" JOINED_STATUS="$2" bun --no-env-file run -)
}
candidate_replay(){ bun --no-env-file "$BILLING_RUNTIME_CLOUD/scripts/replay-polar-delivery.ts" "$1.json"; }
(cd "$BILLING_RUNTIME_CLOUD" && bun --no-env-file src/migrate.ts >/dev/null)
oldpg 'CREATE ROLE polar_reader LOGIN; GRANT USAGE ON SCHEMA billing TO polar_reader; GRANT SELECT ON billing.polar_writer,billing.polar_legacy_grant,billing.polar_rollback_release TO polar_reader'
python3 "$fixture" source "$POLAR_CONTROL_ORACLES/src" "$OLD"
python3 - <<'PY'
import sqlite3
with sqlite3.connect("source.sqlite") as db:
    for table in ["effect","delivery","checkout","subscription","customer","product","generation"]:
        db.execute("DELETE FROM polar_admission_"+table)
PY
python3 "$fixture" receipt source.sqlite source 2024-01-01T00:00:02.000Z >fence.json
cli polar-admission-bootstrap source.sqlite seeded.sqlite >seed.json
start_db "$PWD/initial-db" seeded.sqlite
export POLAR_INGRESS_GENERATION="$(q seed.json generation)" POLAR_CONTROL_READ_END="$(q seed.json readEnd)" POLAR_CONTROL_LEDGER_SHA256="$(q seed.json ledgerSha256)"
export POLAR_CONTROL_GRANT=732e020a-5e66-4fb7-a080-315000000001 POLAR_CONTROL_PREVIOUS_GRANT=none POLAR_WRITER_REVISION=0
writer legacy turso
route original 200
test "$(wc -l <dispatch.log)" = 1
export POLAR_CONTROL_PREVIOUS_GRANT=$POLAR_CONTROL_GRANT
cli polar-admission-control turso fence >stopped.json
test "$(q stopped.json unsettledEffects)" = 0
route original 503
stop_db
find initial-db -path "*/dbs/default/data" -type f -print >source-db-path
test "$(wc -l <source-db-path)" = 1
python3 - <<'PY'
import sqlite3
from pathlib import Path
with sqlite3.connect(Path("source-db-path").read_text().strip()) as source,sqlite3.connect("frozen.sqlite") as target:
    source.backup(target)
PY
cp frozen.sqlite recovery.sqlite
export BILLING_WRITERS_FENCED_AT="$(timeutc)"
python3 "$fixture" receipt frozen.sqlite source "$(timeutc)" >fence.json
export POLAR_ROLLBACK_GENERATION="$(q fence.json receiptSha256)"
cli capture-auth frozen.sqlite auth.enc >/dev/null
cli import-auth auth.enc >/dev/null
cli capture-alert-state frozen.sqlite alert.enc >/dev/null
cli import-alert-state alert.enc >/dev/null
cli capture-billing-state frozen.sqlite billing.enc >/dev/null
cli import-billing-state billing.enc >/dev/null
bun "$BILLING_RUNTIME_CLOUD/../../../packages/oracles/src/import-polar-reconciliation.ts" fence.json >/dev/null
cli capture-polar-ledger frozen.sqlite polar.enc >frozen-ledger.json
test "$(q frozen-ledger.json digest)" = "$(q stopped.json ledgerSha256)"
cli import-polar-ledger polar.enc >/dev/null
start_db "$PWD/forward-fenced-db" frozen.sqlite
export POLAR_WRITER_REVISION=1
writer candidate turso
candidate_replay original
route newalias 0
candidate_replay newalias
candidate_replay newalias
test "$(oldpg 'SELECT count(*) FROM billing.polar_effect')" = 0
test "$(oldpg "SELECT count(*) FROM billing.polar_delivery WHERE outcome='repeated' AND delivery_id='newalias' AND legacy_canonical_delivery_id='original'")" = 1
export POLAR_WRITER_REVISION=2
writer close
if candidate_replay original >closed-attempt.log 2>&1; then exit 1; fi
cli capture-billing-rollback-roster "$BILLING_ROLLBACK_ROSTER" >/dev/null
export BILLING_WRITERS_FENCED_AT="$(timeutc)"
python3 "$fixture" receipt "$BILLING_ROLLBACK_ROSTER" source "$(timeutc)" >fence.json
cli replay-alert-state alert.enc auth.enc recovery.sqlite billing.enc polar.enc >recovered.json
cli replay-alert-state alert.enc auth.enc recovery.sqlite billing.enc polar.enc >retry.json
stop_db
start_db "$PWD/recovered-db" recovery.sqlite
export POLAR_INGRESS_GENERATION="$(q fence.json receiptSha256)" POLAR_CONTROL_READ_END="$(q fence.json readCompletedAt | sed 's/Z$/000Z/')"
cli polar-admission-control turso read >recovered-ledger.json
export POLAR_CONTROL_LEDGER_SHA256="$(q recovered-ledger.json ledgerSha256)" POLAR_CONTROL_GRANT=732e020a-5e66-4fb7-a080-315000000002 POLAR_WRITER_REVISION=3
writer legacy turso
route original 200
route newalias 200
route fresh 200
test "$(wc -l <dispatch.log)" = 1
if candidate_replay original >legacy-owned-attempt.log 2>&1; then exit 1; fi
test "$(oldpg 'SELECT revision FROM billing.polar_writer WHERE singleton')" = 4
stop_db
python3 - <<'PYCODE'
import base64
import hashlib
import json
import sqlite3
from pathlib import Path

def load(path):
    return json.loads(Path(path).read_text())

def counter(db, query):
    return db.execute(query).fetchone()[0]

with sqlite3.connect(Path("recovered-db/dbs/default/data")) as db:
    counts = [counter(db, "SELECT count(*) FROM polar_admission_" + table) for table in ("delivery", "effect")]
    aliases = db.execute("SELECT delivery_id,canonical_delivery_id FROM polar_admission_delivery ORDER BY delivery_id").fetchall()
    assert counts == [3, 1] and aliases == [("fresh","original"),("newalias","original"),("original","original")]
    assert not db.execute("PRAGMA foreign_key_check").fetchall()
retry = load("retry.json")
assert retry["authChanges"] == retry["applied"] == retry["billing"]["applied"] == 0
proof = {
    "writerRevisions": [1, 2, 3, 4], "sourceReceiptSha256": load("seed.json")["generation"],
    "signedBodySha256": hashlib.sha256(base64.b64decode(load("original.json")["bodyBase64"])).hexdigest(),
    "frozenLedgerSha256": load("frozen-ledger.json")["digest"],
    "recoveredLedgerSha256": load("recovered-ledger.json")["ledgerSha256"],
    "recoveredGeneration": load("recovered-ledger.json")["generation"],
    "legacyInitialStatus": 200, "legacyFencedStatus": 503, "candidateOutcomes":["repeated","repeated","duplicate"],
    "recoveredStatuses": [200, 200, 200], "acknowledgedEffects": counts[1], "candidateEffects": 0,
    "recoveredDeliveryCount": counts[0], "rollbackReplayChanges": 0, "networkInterfaces": ["lo"],
}
print(json.dumps(proof, separators=(",", ":")))
PYCODE
