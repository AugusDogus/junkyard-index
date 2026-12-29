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
DO $$ BEGIN ASSERT search.verify_default_count(), 'changed services failed verification'; END $$;
COMMIT;
DO $$ BEGIN
  ASSERT (SELECT valid AND groups = (SELECT jsonb_agg(jsonb_build_object('source',source,'service',service,'vehicles',vehicles)
      ORDER BY source COLLATE "C", service COLLATE "C") FROM (
        SELECT source,service,count(*) AS vehicles FROM search.vehicle GROUP BY 1,2) counted)
    FROM search.default_count_receipt), 'receipt differs from the indexed cars';
END $$;
BEGIN;
UPDATE search.vehicle SET service='unknown' WHERE vin='first';
DO $$ BEGIN ASSERT NOT (SELECT valid FROM search.default_count_receipt), 'later search write retained stale receipt'; END $$;
ROLLBACK;
DO $$ BEGIN ASSERT (SELECT valid FROM search.default_count_receipt), 'rollback lost prior receipt'; END $$;
BEGIN;
DELETE FROM inventory.vehicle WHERE vin='first';
DO $$ BEGIN ASSERT NOT (SELECT valid FROM search.default_count_receipt), 'FK cascade left stale receipt'; END $$;
ROLLBACK;
BEGIN;
TRUNCATE search.vehicle;
DO $$ BEGIN ASSERT NOT search.verify_default_count(), 'missing index looked complete'; END $$;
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
printf '%s\n' "SELECT search.verify_default_count();" >&"${WRITER[1]}"
read -rt 10 marker <&"${WRITER[0]}"
test "$marker" = t
bun run verify:default-guest-page 2 1
printf '%s\n' 'COMMIT;' '\q' >&"${WRITER[1]}"
wait "$writer_pid"
bun run verify:default-guest-page 1 2
"${db[@]}" -c "UPDATE search.vehicle SET color=color"
bun run verify:default-guest-page 1 2

# Both undos restore what migrations 76 and 77 changed, and both migrations apply again while a
# save holds the table: 76 waits for it instead of failing the run.
"${db[@]}" -c "UPDATE search.facet_count SET vehicles=vehicles+1" -c "DELETE FROM inventory.live_model_count"
"${db[@]}" -f src/migrations/stop-live-model-count.undo.sql -f src/migrations/verify-from-yard-points.undo.sql >/dev/null
"${db[@]}" <<'SQL'
SET plpgsql.check_asserts = on;
DO $$ BEGIN
  ASSERT (SELECT count(*) = 4 FROM pg_trigger WHERE tgname LIKE 'live_models_%'), 'undo 76 did not restore the triggers';
  ASSERT (SELECT sum(vehicles) = 4 FROM inventory.live_model_count), 'undo 76 did not count the live cars';
  ASSERT (SELECT sum(vehicles) = 4 FROM search.facet_count), 'undo 77 did not count the facets';
  UPDATE search.facet_count SET vehicles=vehicles+1;
  ASSERT NOT search.verify_default_count(), 'undo 77 did not restore the facet check';
END $$;
DELETE FROM effect_sql_migrations WHERE migration_id >= 76;
SQL
coproc SAVE { "${db[@]}"; }
save_pid=$SAVE_PID
printf '%s\n' "BEGIN; LOCK TABLE inventory.vehicle IN ROW EXCLUSIVE MODE; SELECT 'saving';" >&"${SAVE[1]}"
read -rt 10 marker <&"${SAVE[0]}"
test "$marker" = saving
printf '%s\n' "SELECT pg_sleep(2);" 'COMMIT;' '\q' >&"${SAVE[1]}"
migrated="$(bun src/migrate.ts)"
grep -q "could not be dropped" <<<"$migrated"
wait "$save_pid"
"${db[@]}" <<'SQL'
SET plpgsql.check_asserts = on;
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT FROM pg_trigger WHERE tgname LIKE 'live_models_%'), 'migration 76 left a trigger';
  ASSERT search.verify_default_count(), 'migration 77 still reads the facets';
END $$;
SQL
echo "Verified both service counts, cards, dirty projection fallback and transaction visibility."
