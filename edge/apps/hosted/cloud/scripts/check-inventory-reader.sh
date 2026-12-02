#!/usr/bin/env bash
set -euo pipefail
test -S "${TEST_PG_SOCKET:?Run check:inventory-reader with disposable Postgres}/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
bun src/migrate.ts
"$TEST_PG_BIN/psql" -Xq -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres <<'SQL'
CREATE ROLE guest_reader LOGIN;
GRANT USAGE ON SCHEMA inventory, search TO guest_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA inventory, search TO guest_reader;

INSERT INTO inventory.search_visibility VALUES (true, 1, '[]', '[{"source":"pyp","publishedAt":1}]');
INSERT INTO inventory.car_sitemap
  (singleton, paths, captured_at, projection_sequence, capture_sha256, make_catalog)
  VALUES (true, ARRAY['/cars/ford'], 1, 1, repeat('a',64),
    '{"pages":[{"name":"Ford","slug":"ford"}],"routes":{}}');
INSERT INTO inventory.directory_sitemap
  (kind, entries, captured_at, projection_sequence, capture_sha256, region_pages, legacy_pyp_paths)
  VALUES ('hubs', '[]', 1, 1, repeat('a',64), '{"regions":[{"name":"Ohio","slug":"ohio"}]}',
    '{"42":"/junkyards/ohio/north"}');
SQL

workerd=(../../../node_modules/.bun/workerd@*/node_modules/workerd/bin/workerd)
"${workerd[0]}" test -I.alchemy/bundles/ApiBudget \
  -edb="unix:$TEST_PG_SOCKET/.s.PGSQL.5432" scripts/inventory-reader.capnp marketing
