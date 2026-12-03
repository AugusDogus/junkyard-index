#!/usr/bin/env bash
set -euo pipefail
pg_bin="${PG_BINDIR:-$(pg_config --bindir)}"
db_dir="$(mktemp -d "${TEST_PG_TMPDIR:-/tmp}/jyi-postgres.XXXXXXXX")"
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
TEST_PG_SOCKET="$db_dir" TEST_PG_BIN="$pg_bin" "$@"
