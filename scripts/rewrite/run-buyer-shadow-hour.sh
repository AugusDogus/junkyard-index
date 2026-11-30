#!/usr/bin/env bash
set -euo pipefail
umask 077
bun_bin=${1:?Pass the tested absolute Bun executable}
out=${2:?Pass the private evidence directory}
cache="$HOME/.cache/junkyard-index/rewrite-deploy"
script=edge/packages/oracles/src/capture-hourly-shadow.ts
"$bun_bin" --env-file="$HOME/dev/junkyard-index/.env" --env-file="$cache/parallel.env" --env-file="$cache/database.env" "$script" capture "$out"
if [[ -f "$out/47-report.json" ]]; then
  "$bun_bin" "$script" finalize "$out"
fi
