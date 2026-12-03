#!/usr/bin/env bash
set -euo pipefail
test -S "$TEST_PG_SOCKET/.s.PGSQL.5432"
export POLAR_REHEARSAL_USER="$(id -un)"
export PG_MIGRATION_URL="postgresql://$POLAR_REHEARSAL_USER@localhost/postgres?host=$TEST_PG_SOCKET"
unshare -Urn -- bash -c '
  ip link set lo up
  test "$(ip -o link show | wc -l)" = 1
  bun --no-env-file src/migrate.ts >/dev/null
  bun --no-env-file run verify:polar-rehearsal
'
