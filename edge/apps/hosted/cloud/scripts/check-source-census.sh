#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
bun src/migrate.ts >/dev/null
bun src/migrate.ts >/dev/null
bun run verify:source-census
bun test src/tritown/postgres.test.ts
bun test src/vinplus/observation.test.ts
