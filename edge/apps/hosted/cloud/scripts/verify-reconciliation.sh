#!/usr/bin/env bash
set -euo pipefail
# This socket and all captures live inside the launcher's disposable cluster.
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
psql=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
capture() {
  "${psql[@]}" >"$1" <<'SQL'
SELECT json_build_object('table','yard','row',row_to_json(y)) FROM fixture.yard y ORDER BY source COLLATE "C", code COLLATE "C";
SELECT json_build_object('table','vehicle','row',row_to_json(v)) FROM fixture.vehicle v ORDER BY vin;
SQL
}
old="$TEST_PG_SOCKET/before.ndjson"
new="$TEST_PG_SOCKET/after.ndjson"
bun src/migrate.ts
"${psql[@]}" <<'SQL'
CREATE SCHEMA fixture;
CREATE TABLE fixture.yard (LIKE inventory.yard INCLUDING ALL);
CREATE TABLE fixture.vehicle (LIKE inventory.vehicle INCLUDING ALL);
INSERT INTO fixture.yard(source,code,name,city,state,updated_at)
VALUES ('byot','a','North','Austin','TX',1), ('byot','z','Retired','Austin','TX',1);
INSERT INTO fixture.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
SELECT vin,'byot',2000,'Ford','Ranger',CASE WHEN vin='002' THEN 'z' ELSE 'a' END,'North','Texas','TX',0,0,1,1
FROM (VALUES ('001'),('002'),('003')) AS v(vin);
SQL
capture "$old"
old_sha=$(sha256sum "$old" | cut -d' ' -f1)
bun src/seed-inventory.ts "$old" "$old_sha"
bun src/build-search.ts
"${psql[@]}" <<'SQL'
UPDATE fixture.yard SET name='New North' WHERE code='a';
DELETE FROM fixture.yard WHERE code='z';
INSERT INTO fixture.yard(source,code,name,city,state,updated_at) VALUES ('byot','b','South','Austin','TX',2);
UPDATE fixture.vehicle SET location_code='b',year=2020 WHERE vin='002';
DELETE FROM fixture.vehicle WHERE vin='001';
INSERT INTO fixture.vehicle SELECT (jsonb_populate_record(NULL::fixture.vehicle,to_jsonb(v) || '{"vin":"004","make":"Honda"}')).* FROM fixture.vehicle v WHERE vin='003';
SQL
capture "$new"
new_sha=$(sha256sum "$new" | cut -d' ' -f1)
run() { bun src/reconcile-inventory.ts "$old" "$old_sha" "$new" "$1"; }
expect_failure() {
  if "$@" >"$TEST_PG_SOCKET/refusal.log" 2>&1; then
    echo 'A reconciliation expected to fail was accepted.' >&2
    exit 1
  fi
}
expect_failure run "$(printf '%064d' 1)"
# Postgres discards an unknown incoming column. The final digest must detect
# that loss after the index and facets were rebuilt, and roll everything back.
jq -c 'if .table=="vehicle" then .row.unrecognized="drift" else . end' "$new" >"$TEST_PG_SOCKET/drift.ndjson"
drift_sha=$(sha256sum "$TEST_PG_SOCKET/drift.ndjson" | cut -d' ' -f1)
expect_failure bun src/reconcile-inventory.ts "$old" "$old_sha" "$TEST_PG_SOCKET/drift.ndjson" "$drift_sha"
grep -q 'Read-back verification failed for vehicle' "$TEST_PG_SOCKET/refusal.log"
test "$("${psql[@]}" -c 'SELECT count(*) FROM inventory.reconciliation')" = 0
test "$("${psql[@]}" -c "SELECT count(*) FROM search.vehicle WHERE vin='001'")" = 1
# A later wholesale refresh could otherwise mask the independent crawler's effects.
"${psql[@]}" -c "INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed) VALUES('byot','a','2020-01-01',1,repeat('a',64),1,1)"
expect_failure run "$new_sha"
grep -Fq 'Independent crawls have published inventory' "$TEST_PG_SOCKET/refusal.log"
test "$("${psql[@]}" -c 'SELECT count(*) FROM inventory.reconciliation')" = 0
"${psql[@]}" -c "DELETE FROM inventory.crawl_publication WHERE source='byot' AND yard='a' AND day='2020-01-01'"
run "$new_sha"
run "$new_sha"
expect_failure bun src/reconcile-inventory.ts "$new" "$new_sha" "$old" "$old_sha"
test "$("${psql[@]}" -c 'SELECT count(*) FROM inventory.reconciliation')" = 1
test "$("${psql[@]}" -c "SELECT string_agg(vin || ':' || (card->>'locationName') || ':' || year,',' ORDER BY vin) FROM search.vehicle")" = '002:South:2020,003:New North:2000,004:New North:2000'
test "$("${psql[@]}" -c "SELECT string_agg(make || ':' || vehicles,',' ORDER BY make,location_code) FROM search.facet_count")" = 'Ford:1,Ford:1,Honda:1'
echo 'Verified changed, moved, removed and new VINs, yard metadata, facets, rollback and replay.'
