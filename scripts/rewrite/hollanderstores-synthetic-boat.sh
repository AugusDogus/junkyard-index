#!/usr/bin/env bash
set -euo pipefail

# From this repository, with candidate edge/ and its frozen dependencies already on Boat:
# bash scripts/rewrite/hollanderstores-synthetic-boat.sh BOX_ID /home/user/hollander/edge
if [[ "${1:-}" == "--inside" ]]; then
  candidate=$2
  scratch=$(cd "$(dirname "$0")" && pwd)
  export PATH="$HOME/.bun/bin:$PATH"
  mkdir "$scratch/pin"
  tar -xzf "$scratch/legacy.tar.gz" -C "$scratch/pin"
  # Matches zod's resolved version in the pinned legacy bun.lock.
  (cd "$scratch/pin" && bun add --exact zod@3.25.76 > "$scratch/deps.log" 2>&1)
  bun "$scratch/oracle.mjs" "$scratch/pin" "$candidate"

  # Point a second run at an isolated projection with one deliberately wrong
  # publication field. Original candidate sources and installed packages stay in place.
  mutant="$scratch/mutant"
  src="$mutant/packages/crawlers/src"
  mkdir -p "$src"
  cp -R "$candidate/packages/crawlers/src/hollanderstores" "$src/"
  cp "$candidate/packages/crawlers/src/"{inventory-html,inventory-vin}.ts "$src/"
  ln -s "$candidate/packages/crawlers/node_modules" "$mutant/packages/crawlers/node_modules"
  grep -q 'pricesUrl: null' "$src/hollanderstores/vehicle.ts"
  sed -i 's/pricesUrl: null/pricesUrl: "https:\/\/synthetic.invalid\/changed"/' "$src/hollanderstores/vehicle.ts"
  if bun "$scratch/oracle.mjs" "$scratch/pin" "$mutant" > "$scratch/mutation.log" 2>&1; then
    echo "Projection mutation unexpectedly passed" >&2
    exit 1
  fi
  grep -q 'ordered publication differs at leblancsauto' "$scratch/mutation.log"
  echo "Negative control rejected the changed pricesUrl at leblancsauto."
  exit 0
fi

box=${1:?Pass an existing Boat box ID}
candidate=${2:?Pass the absolute path of the installed candidate edge directory}
[[ "$candidate" =~ ^/[a-zA-Z0-9/_.-]+$ ]] || { echo 'Invalid Boat checkout path' >&2; exit 1; }
pin=564e6ffc2515cf14820ade8c9c727e0bf88ec004
root=$(git rev-parse --show-toplevel)
local_scratch=$(mktemp -d)
remote_scratch="/home/user/hollander-synthetic/$(basename "$local_scratch")"
cleanup() {
  rm -rf -- "$local_scratch"
  boat exec "$box" -- "rm -rf -- '$remote_scratch'"
}
trap cleanup EXIT
# Only code necessary to execute the pinned parser and snapshot. Their runtime
# imports include canonical normalization and the qualified source threshold tables.
git -C "$root" archive --format=tar.gz --output="$local_scratch/legacy.tar.gz" "$pin" \
  tsconfig.json src/lib/{vehicle-engine,vehicle-name,yard-name,region,slug}.ts \
  src/server/ingestion/{hollanderstores-parser,hollanderstores-yard-metadata,hollanderstores-vin,hollanderstores-census,hollanderstores-snapshot,hollanderstores-limits,beavers-html,inventory-html,inventory-vin,normalization,vehicle-photo,source-validation,bigd-yard-metadata,harrys-yard-metadata,budget-yard-metadata,urgiis-configuration,vanderhaags-yards}.ts
cp "$root/scripts/rewrite/hollanderstores-synthetic-oracle.mjs" "$local_scratch/oracle.mjs"
cp "$root/scripts/rewrite/hollanderstores-synthetic-boat.sh" "$local_scratch/run.sh"
boat push "$box" "$local_scratch" --to "$remote_scratch"
boat exec "$box" -- "bash '$remote_scratch/run.sh' --inside '$candidate'"
