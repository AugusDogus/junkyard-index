#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
bun src/migrate.ts
"${db[@]}" <<'SQL'
SET plpgsql.check_asserts = on;
INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES
 ('alshned','bristol','Bristol Yard','Bristol','TN',1),('row52','4','Row 52 Yard','Seattle','WA',1);
INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
 SELECT vin,source,2000,'Ford','Focus',code,'Fixture Yard','Tennessee','TN',0,0,1,1
 FROM (VALUES ('first','alshned','bristol'),('second','row52','4'),('third','row52','4'),('fourth','row52','4')) v(vin,source,code);
DO $$ BEGIN ASSERT NOT (SELECT valid FROM search.default_count_receipt), 'empty bootstrap enabled the fast path'; END $$;
DO $$ BEGIN ASSERT NOT search.verify_default_count(), 'unbuilt index appeared verified'; END $$;
SQL
bun src/build-search.ts
"${db[@]}" <<'SQL'
SET plpgsql.check_asserts = on;
DO $$ BEGIN ASSERT (SELECT valid FROM search.default_count_receipt), 'full build did not establish verified counts'; END $$;
BEGIN;
UPDATE search.vehicle SET service=CASE vin WHEN 'first' THEN 'full_service' WHEN 'second' THEN 'both' WHEN 'third' THEN 'self_service' ELSE 'unknown' END;
DO $$ BEGIN ASSERT NOT (SELECT valid FROM search.default_count_receipt), 'search write retained stale receipt'; END $$;
DELETE FROM search.facet_count;
INSERT INTO search.facet_count(source,location_code,service,make,make_aliases,year,color,vehicles)
 SELECT source,location_code,service,make,make_aliases,year,color,count(*) FROM search.vehicle GROUP BY 1,2,3,4,5,6,7;
DO $$ BEGIN ASSERT search.verify_default_count(), 'repaired source and service groups failed verification'; END $$;
COMMIT;
BEGIN;
UPDATE search.facet_count SET service='unknown' WHERE service='full_service';
DO $$ BEGIN
  ASSERT NOT (SELECT valid FROM search.default_count_receipt), 'facet write retained stale receipt';
  ASSERT NOT search.verify_default_count(), 'same global total hid a service mismatch';
END $$;
ROLLBACK;
DO $$ BEGIN ASSERT (SELECT valid FROM search.default_count_receipt), 'rollback lost prior receipt'; END $$;
BEGIN;
UPDATE search.facet_count SET source='alshned',location_code='bristol' WHERE service='self_service';
DO $$ BEGIN ASSERT NOT search.verify_default_count(), 'matching service totals hid a source change'; END $$;
ROLLBACK;
BEGIN;
DELETE FROM inventory.vehicle WHERE vin='first';
DO $$ BEGIN ASSERT NOT (SELECT valid FROM search.default_count_receipt), 'FK cascade left stale receipt'; END $$;
ROLLBACK;
BEGIN;
TRUNCATE search.facet_count;
DO $$ BEGIN ASSERT NOT search.verify_default_count(), 'missing facets looked complete'; END $$;
ROLLBACK;
BEGIN;
DELETE FROM search.default_count_receipt;
DO $$ BEGIN ASSERT search.verify_default_count(), 'validated refresh failed to reestablish receipt'; END $$;
ROLLBACK;
SQL

# Until the writer commits, an independent reader must see the previous
# complete counts and cards, including after verification in the writer.
coproc WRITER { "${db[@]}"; }
writer_pid=$WRITER_PID
printf '%s\n' "BEGIN; UPDATE search.vehicle SET service='full_service' WHERE vin='third'; SELECT 'partial';" >&"${WRITER[1]}"
read -rt 10 marker <&"${WRITER[0]}"
test "$marker" = partial
bun run verify:default-guest-page 2 1
printf '%s\n' "UPDATE search.facet_count SET service='full_service' WHERE source='row52' AND service='self_service'; SELECT search.verify_default_count();" >&"${WRITER[1]}"
read -rt 10 marker <&"${WRITER[0]}"
test "$marker" = t
bun run verify:default-guest-page 2 1
printf '%s\n' 'COMMIT;' '\q' >&"${WRITER[1]}"
wait "$writer_pid"
bun run verify:default-guest-page 1 2
"${db[@]}" -c 'TRUNCATE search.facet_count'
bun run verify:default-guest-page 1 2
echo "Verified both service counts, cards, dirty projection fallback and transaction visibility."
