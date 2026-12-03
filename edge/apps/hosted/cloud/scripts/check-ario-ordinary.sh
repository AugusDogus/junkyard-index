#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
bun src/migrate.ts >/dev/null
bun test src/autorecycler/ordinary-publication.test.ts
