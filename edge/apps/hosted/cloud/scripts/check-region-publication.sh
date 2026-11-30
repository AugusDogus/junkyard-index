#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
first="$TEST_PG_SOCKET/first.json"
cat > "$first" <<'JSON'
{"capturedAt":691200000,"ownerHidden":[],"publications":[{"source":"aero","publishedAt":691200000}],"yards":[{"source":"aero","code":"fixture","name":"Madison Yard","city":"Madison","state":"WI","metadata":{"name":"Madison Yard","city":"Madison","state":"WI","operator":null},"inventoryUrl":null,"count":1,"check":null}],"arrivals":[{"source":"aero","state":"WI","available":null,"observed":86400000,"count":1}]}
JSON
seed() {
  bun src/seed-region-pages.ts "$1" "$(sha256sum "$1" | cut -d' ' -f1)"
}
reject() {
  if seed "$1" > "$TEST_PG_SOCKET/rejected" 2>&1; then
    echo "Unexpectedly accepted an invalid region publication" >&2
    exit 1
  fi
  grep -Fq "$2" "$TEST_PG_SOCKET/rejected"
}
document() {
  "${db[@]}" -c "SELECT region_pages::text FROM inventory.directory_sitemap WHERE kind='hubs'"
}
bun src/migrate.ts
"${db[@]}" <<'SQL'
INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
VALUES ('aero','fixture','Madison Yard','Madison','WI',1);
INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at,observed_arrival_at)
VALUES ('fixture-vin','aero',2000,'Ford','Focus','fixture','Madison Yard','Wisconsin','WI',0,0,1,1,86400000);
INSERT INTO inventory.directory_sitemap(kind,entries,projection_sequence,captured_at,capture_sha256)
VALUES ('hubs','[{"path":"/junkyards/wisconsin"}]',1,1,repeat('1',64));
SQL
seed "$first" | grep -q 'action: "publish"'
test "$(document | jq '.regions[0].weekly')" = 1
before="$(document)"
seed "$first" | grep -q 'action: "duplicate"'
test "$(document)" = "$before"
"${db[@]}" -c "UPDATE inventory.directory_sitemap SET region_pages=region_pages-'publication' WHERE kind='hubs'"
legacy="$(document)"
reject "$first" "lack a publication clock"
test "$(document)" = "$legacy"
"${db[@]}" -v digest="$(sha256sum "$first" | cut -d' ' -f1)" <<'SQL'
INSERT INTO inventory.yard_page_publication(singleton,context_sha256,facts_sha256,captured_at,pages,taxonomy)
VALUES(true,repeat('0',64),:'digest',691200000,1,'[{}]');
SQL
jq . "$first" > "$TEST_PG_SOCKET/another-encoding.json"
reject "$TEST_PG_SOCKET/another-encoding.json" "lack a publication clock"
seed "$first" | grep -q 'action: "adopt"'
test "$(document)" = "$before"
seed "$first" | grep -q 'action: "duplicate"'

second="$TEST_PG_SOCKET/second.json"
third="$TEST_PG_SOCKET/third.json"
jq '.capturedAt += 86400000' "$first" > "$second"
jq '.capturedAt += 86400000 | .yards[0].metadata.name = "River Yard" | .arrivals[0].observed = .capturedAt' "$second" > "$third"
jq '.capturedAt = 9999999999999' "$first" > "$TEST_PG_SOCKET/future.json"
reject "$TEST_PG_SOCKET/future.json" "future reference time"
test "$(document)" = "$before"

# The writer changes both source tables in one transaction. The publication must
# finish while the writer is open and see both previously committed values.
coproc WRITER { "${db[@]}"; }
writer_pid=$WRITER_PID
printf "%s\n" "BEGIN; UPDATE inventory.yard SET name='River Yard'; UPDATE inventory.vehicle SET observed_arrival_at=864000000; SELECT 'ready';" >&"${WRITER[1]}"
read -rt 10 marker <&"${WRITER[0]}"
test "$marker" = ready
timeout 15 bun src/seed-region-pages.ts "$second" "$(sha256sum "$second" | cut -d' ' -f1)" | grep -q 'action: "publish"'
test "$(document | jq '.regions[0].weekly')" = 0
test "$(document | jq -r '.regions[0].yards[0].name')" = "Madison Yard"
printf "%s\n" 'COMMIT;' '\q' >&"${WRITER[1]}"
wait "$writer_pid"

seed "$second" | grep -q 'action: "duplicate"'
middle="$(document)"
reject "$first" "predates the stored"
jq '.capturedAt += 86400000' "$second" > "$TEST_PG_SOCKET/old-roster.json"
reject "$TEST_PG_SOCKET/old-roster.json" "Postgres region pages differ"
test "$(document)" = "$middle"

# Two valid files with distinct hashes contend for one publication timestamp.
jq -c . "$third" > "$TEST_PG_SOCKET/third-encoding.json"
coproc BLOCKER { "${db[@]}"; }
blocker_pid=$BLOCKER_PID
printf "%s\n" "BEGIN; LOCK TABLE inventory.directory_sitemap IN SHARE ROW EXCLUSIVE MODE; SELECT 'locked';" >&"${BLOCKER[1]}"
read -rt 10 marker <&"${BLOCKER[0]}"
test "$marker" = locked
seed "$third" >"$TEST_PG_SOCKET/race-a" 2>&1 & a=$!
seed "$TEST_PG_SOCKET/third-encoding.json" >"$TEST_PG_SOCKET/race-b" 2>&1 & b=$!
deadline=$((SECONDS+20))
until test "$("${db[@]}" -c "SELECT count(*) FROM pg_locks WHERE relation='inventory.directory_sitemap'::regclass AND mode='ShareRowExclusiveLock' AND NOT granted")" = 2; do
  if ((SECONDS >= deadline)); then
    echo "Both region publishers did not queue for the directory lock" >&2
    exit 1
  fi
  sleep 0.1
done
printf "%s\n" 'COMMIT;' '\q' >&"${BLOCKER[1]}"
wait "$blocker_pid"
outcomes=0
if wait "$a"; then outcomes=$((outcomes+1)); fi
if wait "$b"; then outcomes=$((outcomes+1)); fi
test "$outcomes" = 1
grep -q 'different input or page content at the same publication time' "$TEST_PG_SOCKET/race-a" "$TEST_PG_SOCKET/race-b"
test "$(document | jq '.regions[0].weekly')" = 1
test "$(document | jq -r '.regions[0].yards[0].name')" = 'River Yard'
newest="$(document)"
reject "$second" "predates the stored"
test "$(document)" = "$newest"

# Identical new submissions are idempotent even if both try to publish at once.
jq '.capturedAt += 86400000' "$third" > "$TEST_PG_SOCKET/fourth.json"
seed "$TEST_PG_SOCKET/fourth.json" > "$TEST_PG_SOCKET/same-a" 2>&1 & a=$!
seed "$TEST_PG_SOCKET/fourth.json" > "$TEST_PG_SOCKET/same-b" 2>&1 & b=$!
wait "$a"
wait "$b"
test "$(grep -h 'action: "publish"' "$TEST_PG_SOCKET"/same-{a,b} | wc -l)" = 1
test "$(grep -h 'action: "duplicate"' "$TEST_PG_SOCKET"/same-{a,b} | wc -l)" = 1

"${db[@]}" -c "UPDATE inventory.directory_sitemap SET region_pages=jsonb_set(region_pages,'{regions,0,weekly}','99') WHERE kind='hubs'"
damaged="$(document)"
reject "$TEST_PG_SOCKET/fourth.json" "different input or page content at the same publication time"
test "$(document)" = "$damaged"
echo "Verified original adoption, daily rollover, stable source snapshot, concurrent receipts and corrupt readback."
