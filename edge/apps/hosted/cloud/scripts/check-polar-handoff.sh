#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
export POLAR_HANDOFF_ORGANIZATION_ID=fixture-org
export POLAR_LITE_PRODUCT_ID=C POLAR_LITE_ANNUAL_PRODUCT_ID=D
export POLAR_FULL_PRODUCT_ID=A POLAR_FULL_ANNUAL_PRODUCT_ID=B POLAR_PRODUCT_ID=E
bun src/migrate.ts >/dev/null
bun src/migrate.ts >/dev/null
bun run verify:polar-handoff
