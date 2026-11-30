#!/usr/bin/env bash
set -euo pipefail
pg_bin="${PG_BINDIR:-$(pg_config --bindir)}"
db_dir="$(mktemp -d /tmp/jyi-budget.XXXXXXXX)"
cleanup() {
  if [[ -f "$db_dir/data/postmaster.pid" ]]; then
    "$pg_bin/pg_ctl" -D "$db_dir/data" -m immediate -w stop >/dev/null || return 1
  fi
  rm -rf -- "$db_dir"
  test ! -e "$db_dir"
}
trap cleanup EXIT
"$pg_bin/initdb" -D "$db_dir/data" --no-locale -A trust >"$db_dir/init.log"
"$pg_bin/pg_ctl" -D "$db_dir/data" -l "$db_dir/server.log" \
  -o "-c listen_addresses='' -c unix_socket_directories='$db_dir'" -w start >/dev/null
BUDGET_TEST_SOCKET="$db_dir" bun "$(dirname "$0")/verify-crawl-budget.ts"
