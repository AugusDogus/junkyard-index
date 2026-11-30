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
