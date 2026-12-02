#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
bun src/migrate.ts
if [[ $# -eq 0 ]]; then
  exec bun run verify:pullapart-publication
fi
if [[ $# -ne 2 ]]; then
  echo "Pass the stripped projection evidence and independently verified certificate SHA-256." >&2
  exit 1
fi
oracle="../../../packages/oracles/src/pullapart-projection-baseline.py"
python3 "$oracle" prove "$1" >"$TEST_PG_SOCKET/certificate"
test "$(sha256sum "$TEST_PG_SOCKET/certificate" | cut -d' ' -f1)" = "$2"
seed() { bun src/seed-pullapart-accepted.ts --verified-projection "$1" "$2"; }
head -n1 "$1" >"$TEST_PG_SOCKET/truncated.ndjson"
if seed "$TEST_PG_SOCKET/truncated.ndjson" "$2" >"$TEST_PG_SOCKET/refusal.log" 2>&1; then
  echo "Expected refusal for truncated Pull-A-Part bootstrap evidence." >&2
  exit 1
fi
grep -Fq 'verifier refused' "$TEST_PG_SOCKET/refusal.log"
seed "$1" "$2"
seed "$1" "$2"
"$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres \
  -c "SELECT json_build_object('runId',source_run_id,'publishedAt',published_at,'accepted',accepted,'sha256',sha256,'yards',yard_counts) FROM inventory.source_census_baseline WHERE source='pullapart'" >"$TEST_PG_SOCKET/stored"
python3 - "$TEST_PG_SOCKET/certificate" "$TEST_PG_SOCKET/stored" "$2" <<'PY'
import json, sys
from pathlib import Path
certificate, stored = (json.loads(Path(path).read_text()) for path in sys.argv[1:3])
if stored != {
    "runId": certificate["sourceRunId"], "publishedAt": certificate["publishedAt"],
    "accepted": certificate["uniqueVehicles"], "sha256": sys.argv[3],
    "yards": sorted(({"code":str(y["locationId"]), "accepted":y["acceptedCount"]} for y in certificate["yards"]), key=lambda y:y["code"]),
}:
    sys.exit("Pull-A-Part bootstrap database readback differs from the custody certificate.")
print(f"Verified Pull-A-Part bootstrap, {len(stored['yards'])} yards and {stored['accepted']} accepted VINs.")
PY
