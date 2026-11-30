#!/usr/bin/env bash
set -euo pipefail
: "${TULSA_TEST_ARCHIVE:?Set TULSA_TEST_ARCHIVE to the private Tulsa qualification archive}"
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
bun src/migrate.ts
bun run verify:tulsa-publication "$TULSA_TEST_ARCHIVE"
