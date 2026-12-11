#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
psql=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
history="$TEST_PG_SOCKET/history.ndjson"
cat >"$history" <<'DATA'
{"table":"index_schema","row":{"index_name":"vehicles","version":12}}
{"table":"vehicle_departure","row":{"vin":"fixture","source":"bristol","location_code":"a","year":2000,"make":"Ford","model":"Focus","available_date":null,"first_seen_at":1,"first_sighting":"arrival","departed_at":2,"recorded_at":3}}
{"table":"yard_arrival_baseline","row":{"source":"bristol","location_code":"a","established_at":1}}
{"table":"vin_decode_cache","row":{"pattern":"fixture","data":{"model":"Focus","trim":null},"retry_after":null,"updated_at":4}}
DATA
bun src/migrate.ts
run() { bun src/seed-publication-history.ts "$1" "$(sha256sum "$1" | cut -d' ' -f1)"; }
refuse() {
  if run "$1" >"$TEST_PG_SOCKET/refusal.log" 2>&1; then
    echo "Unexpectedly accepted publication history" >&2
    exit 1
  fi
  grep -Fq "$2" "$TEST_PG_SOCKET/refusal.log"
}
drift="$TEST_PG_SOCKET/drift.ndjson"
jq -c 'if .table=="vin_decode_cache" then .row.future_column=42 else . end' "$history" >"$drift"
refuse "$drift" "Postgres returned different values for vin_decode_cache"
test "$("${psql[@]}" -c 'SELECT (SELECT count(*) FROM inventory.vehicle_departure)+(SELECT count(*) FROM inventory.yard_arrival_baseline)+(SELECT count(*) FROM inventory.vin_decode_cache)+(SELECT count(*) FROM inventory.publication_bootstrap)')" = 0
run "$history"
run "$history" | grep -F 'already-seeded'
refuse "$drift" "already has a different bootstrap"
test "$("${psql[@]}" -c 'SELECT index_version,baselines,departures,patterns FROM inventory.publication_bootstrap')" = '12|1|1|1'
