#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
context="$TEST_PG_SOCKET/context.ndjson"
facts="$TEST_PG_SOCKET/facts.json"
bun src/migrate.ts
"${db[@]}" <<'SQL'
INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
VALUES ('aero','fixture','Fixture Yard','Madison','WI',1);
INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
VALUES ('fixture-vin','aero',2000,'Ford','Focus','fixture','Fixture Yard','Wisconsin','WI',0,0,1,1);
INSERT INTO inventory.directory_sitemap(kind,entries,projection_sequence,captured_at,capture_sha256,region_pages)
VALUES ('hubs','[{"path":"/junkyards/wisconsin/fixture-yard-madison","modified":1}]',1,1,repeat('1',64),'{}');
INSERT INTO inventory.car_sitemap(singleton,paths,captured_at,projection_sequence,capture_sha256,make_catalog)
VALUES (true,'{}',1,1,repeat('1',64),'{"routes":{},"pages":[{"name":"Ford","key":"FORD","slug":"ford","models":[]}]}');
SQL
cat > "$context" <<'JSON'
{"source":"aero","code":"fixture","name":"Fixture Yard","city":"Madison","state":"WI","count":1,"lat":0,"lng":0,"metadata":{"name":"Fixture Yard","city":"Madison","state":"WI","operator":null,"address":null,"postalCode":null,"lat":null,"lng":null,"websiteUrl":null,"phone":null},"inventoryUrl":null,"publishedAt":1,"departedAt":null,"check":null}
JSON
cat > "$facts" <<'JSON'
{"capturedAt":1,"yards":[{"source":"aero","code":"fixture","name":"Fixture Yard","city":"Madison","state":"WI","count":1,"metadata":{"name":"Fixture Yard","city":"Madison","state":"WI","operator":null},"inventoryUrl":null,"check":null}],"publications":[{"source":"aero","publishedAt":1}],"ownerHidden":[]}
JSON
seed() {
  bun src/seed-yard-context.ts "$1" "$(sha256sum "$1" | cut -d' ' -f1)" "$facts" "$(sha256sum "$facts" | cut -d' ' -f1)" "${@:2}"
}
reject() {
  if seed "$1" > "$TEST_PG_SOCKET/rejected" 2>&1; then
    echo "Unexpectedly accepted an invalid yard publication" >&2
    exit 1
  fi
  grep -qF "$2" "$TEST_PG_SOCKET/rejected"
}
seed "$context" | grep -q "status: .seeded"
# Attach raw inputs to a pre-migration bootstrap and verify the repeat is identical.
"${db[@]}" -c "DELETE FROM inventory.native_yard_directory"
seed "$context" | grep -q "already-seeded"
seed "$context" | grep -q "already-seeded"
test "$("${db[@]}" -c "SELECT jsonb_array_length(inputs) FROM inventory.native_yard_directory WHERE committed_at IS NULL")" = 1
sed 's/"publishedAt":1/"publishedAt":2/' "$context" > "$TEST_PG_SOCKET/future"
reject "$TEST_PG_SOCKET/future" "postdates the directory visibility snapshot"
sed 's/"source":"aero"/"source":"unlisted-provider"/' "$context" > "$TEST_PG_SOCKET/unknown"
reject "$TEST_PG_SOCKET/unknown" "Yard publication schema validation failed"
"${db[@]}" -c "UPDATE inventory.yard SET phone='changed' WHERE source='aero' AND code='fixture'"
reject "$context" "captured yard count or contact differs"
test "$("${db[@]}" -c "SELECT count(*) FROM inventory.yard_page_context WHERE context #>> '{yard,phone}' IS NULL")" = 1

# A verified existing snapshot can retain history across live inventory drift.
"${db[@]}" -c "DELETE FROM inventory.native_yard_directory"
seed "$context" --attach-verified-bootstrap | grep -q "already-seeded"
test "$("${db[@]}" -c "SELECT context #>> '{yard,phone}' IS NULL FROM inventory.current_yard_context")" = t
test "$("${db[@]}" -c "SELECT jsonb_array_length(inputs) FROM inventory.native_yard_directory WHERE committed_at IS NULL")" = 1
"${db[@]}" -c "DELETE FROM inventory.native_yard_directory"
bun run verify:directory-sitemap
"${db[@]}" -c "DELETE FROM inventory.native_yard_directory; DELETE FROM inventory.yard_page_context; DELETE FROM inventory.yard_page_publication"
if seed "$context" --attach-verified-bootstrap > "$TEST_PG_SOCKET/rejected" 2>&1; then
  echo "Unexpectedly attached yard history without an existing bootstrap" >&2
  exit 1
fi
grep -qF "Verified history can only be attached to an existing bootstrap" "$TEST_PG_SOCKET/rejected"
