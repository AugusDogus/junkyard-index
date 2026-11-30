#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
psql=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
bun src/migrate.ts
"${psql[@]}" <<'SQL'
INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES ('alshned','bristol','Bristol','Bristol','PA',1),('another','yard','Other','Other','PA',1);
INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
VALUES ('fixture','alshned',2003,'Ford','Focus','bristol','Bristol','Pennsylvania','PA',0,0,1,1);
SQL
read_count() {
  bun -e '
    import { PgClient } from "@effect/sql-pg";
    import { Config, Effect } from "effect";
    import { previousCensusCount } from "./src/inventory-census/accepted-baseline.ts";
    console.log(await Effect.runPromise(Effect.gen(function*(){
      const url = yield* Config.Redacted("PG_MIGRATION_URL");
      return yield* previousCensusCount("alshned", "bristol").pipe(Effect.provide(PgClient.layer({url, maxConnections:1,prepare:false})));
    })));
  '
}
reject() {
  message=$1
  shift
  if "$@" >"$TEST_PG_SOCKET/refusal.log" 2>&1; then
    echo "Expected Bristol baseline refusal." >&2
    exit 1
  fi
  grep -Fq "$message" "$TEST_PG_SOCKET/refusal.log"
}
reject 'no accepted publication baseline' read_count
capture="${1:-$TEST_PG_SOCKET/receipt.json}"
if [[ $# -eq 0 ]]; then
  printf '%s\n' '{"source":"alshned","runId":"fixture","sourceRunId":"fixture-source","status":"success","acceptanceStatus":"accepted","publishedAt":1000,"uniqueVehicles":41}' >"$capture"
fi
count=$(jq -er '.uniqueVehicles' "$capture")
digest=${2:-$(sha256sum "$capture" | cut -d' ' -f1)}
seed() { bun src/seed-bristol-accepted.ts "$1" "$2"; }
reject 'checksum differs' seed "$capture" "$(printf '%064d' 0)"
seed "$capture" "$digest"
test "$(read_count)" = "$count"
seed "$capture" "$digest" | grep -F 'already-seeded'
jq -c '.uniqueVehicles+=1' "$capture" >"$TEST_PG_SOCKET/changed.json"
reject 'different bootstrap' seed "$TEST_PG_SOCKET/changed.json" "$(sha256sum "$TEST_PG_SOCKET/changed.json" | cut -d' ' -f1)"
"${psql[@]}" <<'SQL'
INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed) VALUES
('alshned','bristol','2026-11-29',1,repeat('a',64),62,70),
('alshned','bristol','2026-11-30',2,repeat('b',64),27,29),
('another','yard','2026-12-01',3,repeat('c',64),99,100);
SQL
test "$(read_count)" = 27
seed "$capture" "$digest" | grep -F 'already-seeded'
"${psql[@]}" -c "DELETE FROM inventory.accepted_census_baseline WHERE source='alshned' AND yard='bristol'"
reject 'already has an independent census' seed "$capture" "$digest"
echo "Verified Bristol bootstrap $count with one owned VIN, then a newer independent count of 27."
