#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
db=("$TEST_PG_BIN/psql" -XqAt -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres)
bun src/migrate.ts
bun src/migrate.ts
test "$("${db[@]}" -c "select count(*) from information_schema.tables where table_schema='auth'")" = 4
"${db[@]}" <<'SQL'
INSERT INTO auth."user" (id,name,email) VALUES ('fixture-owner','Fixture','fixture@example.invalid');
INSERT INTO auth.session (id,expires_at,token,updated_at,user_id) VALUES ('fixture-session','2026-01-01 00:00:00.123+00','fixture-token',now(),'fixture-owner');
INSERT INTO auth.account (id,account_id,provider_id,user_id,updated_at) VALUES ('fixture-account','fixture-owner','credential','fixture-owner',now());
SQL
test "$("${db[@]}" -c "select extract(epoch from expires_at)*1000=1767225600123 from auth.session")" = t
"${db[@]}" -c "delete from auth.\"user\" where id='fixture-owner'"
test "$("${db[@]}" -c 'select (select count(*) from auth.account)+(select count(*) from auth.session)')" = 0
