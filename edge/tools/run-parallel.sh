#!/usr/bin/env bash
# Runs independent shell commands at once, at most <jobs> at a time:
#   run-parallel.sh <jobs> <command>...
# Each command's output prints as one block when it ends. Every command runs
# even after a failure, and any failure fails the whole run. Commands must not
# write files that another one reads.
set -uo pipefail
jobs=$1
shift
logs=$(mktemp -d)
trap 'rm -rf -- "$logs"' EXIT
export logs
run() {
  local log status=0 start=$SECONDS
  log=$(mktemp "$logs/XXXXXXXX")
  bash -c "$1" >"$log" 2>&1 </dev/null || status=$?
  {
    flock 9
    printf '::group::exit %s, %ss: %s\n' "$status" "$((SECONDS - start))" "$1"
    cat "$log"
    printf '\n::endgroup::\n'
    if [[ $status -ne 0 ]]; then printf '::error::exit %s: %s\n' "$status" "$1"; fi
  } 9>"$logs/lock"
  return "$status"
}
export -f run
printf '%s\0' "$@" | xargs -0 -P "$jobs" -I{} bash -c 'run "$1" || exit 1' _ {}
