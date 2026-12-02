#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
bun --no-env-file src/migrate.ts
bun --no-env-file run verify:source-pause
python3 -B scripts/check-status-worker.py
