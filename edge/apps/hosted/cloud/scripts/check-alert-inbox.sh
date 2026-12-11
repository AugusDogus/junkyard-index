#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export PG_MIGRATION_URL="postgresql://$(id -un)@localhost/postgres?host=$TEST_PG_SOCKET"
bun src/migrate.ts >/dev/null
bun src/migrate.ts >/dev/null
if [[ ${1:-} == schedule ]]; then
  exec python3 -B scripts/check-alert-schedule-worker.py
fi
"$TEST_PG_BIN/psql" -Xq -v ON_ERROR_STOP=1 -h "$TEST_PG_SOCKET" -d postgres -f scripts/alert-inbox-claims.sql >/dev/null
python3 scripts/check-inbox-contention.py
if [[ ${1:-} == worker ]]; then
  python3 scripts/check-alert-inbox-worker.py
else
  bun run verify:alert-inbox
fi
