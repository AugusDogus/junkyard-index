#!/usr/bin/env bash
set -euo pipefail

# Exercise the actual archive programs with generated data and the complete pinned connector.
pin=564e6ffc2515cf14820ade8c9c727e0bf88ec004
if [[ "${1:-}" == "--inside" ]]; then
  candidate=$2
  scratch=$(cd "$(dirname "$0")" && pwd)
  export PATH="$HOME/.bun/bin:$PATH"
  legacy="$scratch/.reference/junkyard-index"
  scripts="$scratch/scripts/rewrite"
  out="$scratch/expected"
  mkdir -p "$legacy" "$out"
  tar -xzf "$scratch/legacy.tar.gz" -C "$legacy"
  (
    cd "$legacy"
    bun add --exact effect@3.19.19 zod@3.25.76 > "$scratch/deps.log" 2>&1
    bun run - generate < "$scripts/hollanderstores-synthetic-archive.mjs"
    bun run - "$scratch" "$out" generate "$pin" < "$scripts/hollanderstores-golden-pinned.mjs"
    bun run - verify "$out" < "$scripts/hollanderstores-synthetic-archive.mjs"
  )
  cd "$candidate/packages/crawlers"
  bun run - "$scratch" "$out" "$pin" < "$scripts/hollanderstores-golden-compare.mjs"
  exit 0
fi

box=${1:?Pass an existing Boat box ID}
candidate=${2:?Pass the absolute path of the installed candidate edge directory}
[[ "$candidate" =~ ^/[a-zA-Z0-9/_.-]+$ ]] || { echo 'Invalid Boat checkout path' >&2; exit 1; }
root=$(git rev-parse --show-toplevel)
local_scratch=$(mktemp -d)
remote_scratch="/home/user/hollander-synthetic/$(basename "$local_scratch")"
cleanup() {
  rm -rf -- "$local_scratch"
  boat exec "$box" -- "rm -rf -- '$remote_scratch' && test ! -e '$remote_scratch'"
}
trap cleanup EXIT
# Source-only allowlist for the pinned parser, snapshot, HTTP reader and full wire cursor.
git -C "$root" archive --format=tar.gz --output="$local_scratch/legacy.tar.gz" "$pin" \
  tsconfig.json src/lib/{vehicle-engine,vehicle-name,yard-name,region,slug}.ts \
  src/server/ingestion/{hollanderstores-parser,hollanderstores-yard-metadata,hollanderstores-vin,hollanderstores-census,hollanderstores-snapshot,hollanderstores-limits,beavers-html,inventory-html,inventory-vin,normalization,vehicle-photo,source-validation,bigd-yard-metadata,harrys-yard-metadata,budget-yard-metadata,urgiis-configuration,vanderhaags-yards}.ts \
  src/server/ingestion/{hollanderstores-client,hollanderstores-cursor,hollanderstores-connector,ipullupull-response-text,ingestion-validation,provider-body,provider-failure,inventory-checkpoint-fingerprint}.ts
mkdir -p "$local_scratch/scripts/rewrite"
cp "$root/scripts/rewrite/"hollanderstores-{golden-archive,golden-pinned,golden-compare,synthetic-archive}.mjs "$local_scratch/scripts/rewrite/"
cp "$root/scripts/rewrite/hollanderstores-synthetic-golden-boat.sh" "$local_scratch/run.sh"
boat push "$box" "$local_scratch" --to "$remote_scratch"
boat exec "$box" -- "bash '$remote_scratch/run.sh' --inside '$candidate'"
