#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
facts="$TEST_PG_SOCKET/facts.json"
history="$TEST_PG_SOCKET/history.json"
cat > "$facts" <<'JSON'
{"capturedAt":100,"yards":[{"source":"aero","code":"yard","name":"Test","city":"Madison","state":"WI","metadata":null,"inventoryUrl":null,"count":1,"check":null}],"publications":[{"source":"aero","publishedAt":99}],"ownerHidden":[]}
JSON
echo '[["/cars/ford/retired","/cars/ford/focus"]]' > "$history"
facts_sha=$(sha256sum "$facts" | cut -d' ' -f1)
history_sha=$(sha256sum "$history" | cut -d' ' -f1)
bun src/migrate.ts
"${db[@]}" -v sha="$facts_sha" <<'SQL'
INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES ('aero','yard','Test','Madison','WI',99);
INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at) VALUES ('vin','aero',2001,'Ford','Focus','yard','Test','Wisconsin','WI',0,0,99,99);
INSERT INTO inventory.car_sitemap(singleton,paths,captured_at,projection_sequence,capture_sha256,make_catalog)
VALUES (true,'{}',100,0,:'sha','{"routes":{},"pages":[{"key":"FORD","slug":"ford","name":"Ford","count":1,"indexable":false,"latest":99,"current":1,"stale":null,"totalYards":1,"models":[{"name":"Focus","slug":"focus","title":"Ford Focus","count":1,"minYear":2001,"maxYear":2001,"indexable":false}],"topYards":[]}]}');
INSERT INTO inventory.yard_page_publication VALUES(true,:'sha',:'sha',100,1,'[{}]');
INSERT INTO inventory.yard_page_context(path,source,code,context) VALUES('/junkyards/wisconsin/test','aero','yard','{"yard":{"dormant":null,"source":"aero","code":"yard","headline":"Test","city":"Madison","state":"WI","publishedAt":98,"path":{"href":"/junkyards/wisconsin/test","region":{"name":"Wisconsin","country":"US"}}},"checkedAt":98,"checkUnknown":false}');
SQL
seed() {
  bun src/seed-model-pages.ts "$facts" "$facts_sha" "$history" "$history_sha"
}
seed
receipt=$("${db[@]}" -c "SELECT md5(string_agg(document::text, '' ORDER BY position)) FROM inventory.model_document")
test "$("${db[@]}" -c "SELECT document #>> '{yards,0,publishedAt}' FROM inventory.model_document WHERE position=0")" = 99
test "$("${db[@]}" -c "SELECT document #>> '{arrivals,0,vin}' FROM inventory.model_document WHERE position=0")" = vin
test "$("${db[@]}" -c "SELECT page_count FROM inventory.model_publication WHERE singleton")" = 1
test "$("${db[@]}" -c "SELECT model_catalog IS NULL FROM inventory.car_sitemap")" = t
"${db[@]}" -c "UPDATE inventory.vehicle SET color='changed' WHERE vin='vin'"
if seed >"$TEST_PG_SOCKET/rejected-conflict.log" 2>&1; then exit 1; fi
grep -Fq 'Model documents disagree at the same publication time' "$TEST_PG_SOCKET/rejected-conflict.log"
"${db[@]}" -c "UPDATE inventory.vehicle SET color=NULL WHERE vin='vin'"
other_facts="$TEST_PG_SOCKET/other-directory.json"
sed 's/"capturedAt":100/"capturedAt":101/' "$facts" > "$other_facts"
other_sha=$(sha256sum "$other_facts" | cut -d' ' -f1)
if bun src/seed-model-pages.ts "$other_facts" "$other_sha" "$history" "$history_sha" >"$TEST_PG_SOCKET/rejected-directory.log" 2>&1; then exit 1; fi
grep -Fq "ModelDirectoryMismatch" "$TEST_PG_SOCKET/rejected-directory.log"
grep -Fq "received SHA-256 $other_sha at 101" "$TEST_PG_SOCKET/rejected-directory.log"
grep -Fq "published SHA-256 $facts_sha at 100" "$TEST_PG_SOCKET/rejected-directory.log"
grep -Fq "Retry seed:model-pages with the directory file used by seed:yard-context" "$TEST_PG_SOCKET/rejected-directory.log"
test "$("${db[@]}" -c "SELECT md5(string_agg(document::text, '' ORDER BY position)) FROM inventory.model_document")" = "$receipt"
seed
"${db[@]}" -c "UPDATE inventory.car_sitemap SET make_catalog=jsonb_set(make_catalog,'{pages,0,models,0,minYear}','2000')"
if seed >"$TEST_PG_SOCKET/rejected-year.log" 2>&1; then exit 1; fi
grep -Fq 'Refresh the make projection' "$TEST_PG_SOCKET/rejected-year.log"
"${db[@]}" -c "UPDATE inventory.car_sitemap SET make_catalog=jsonb_set(make_catalog,'{pages,0,models,0,minYear}','2001')"
"${db[@]}" -c "UPDATE inventory.vehicle SET missing_since_at=100 WHERE vin='vin'"
if seed >"$TEST_PG_SOCKET/rejected.log" 2>&1; then exit 1; fi
grep -Fq 'Refresh the make projection' "$TEST_PG_SOCKET/rejected.log"
test "$("${db[@]}" -c "SELECT md5(string_agg(document::text, '' ORDER BY position)) FROM inventory.model_document")" = "$receipt"

# Retain the old two-key bootstrap and recover its make history before a native build.
"${db[@]}" <<'SQL'
UPDATE inventory.vehicle SET missing_since_at=NULL WHERE vin='vin';
UPDATE inventory.car_sitemap SET make_board='[]',make_catalog=jsonb_set(make_catalog,'{routes}',
  '{"live":[{"key":"FORD","slug":"ford"}],"retired":{"/cars/old":"/cars"}}');
SQL
make_capture="$TEST_PG_SOCKET/makes.json"
echo '{"rollups":[["aero","yard","Ford","Focus",1,2001,2001]],"history":[["/cars/old","/cars/honda"]]}' > "$make_capture"
attach_history() {
  bun src/seed-make-pages.ts --history-only "$make_capture" "$(sha256sum "$make_capture" | cut -d' ' -f1)"
}
attach_history
attach_history
sed -i 's|/cars/honda|/cars|' "$make_capture"
if attach_history >"$TEST_PG_SOCKET/rejected-history.log" 2>&1; then exit 1; fi
grep -Fq 'Make redirect history differs' "$TEST_PG_SOCKET/rejected-history.log"
bun run verify:site-car-pages
