#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(git rev-parse --show-toplevel)
output=$(realpath -- "${1:?Pass a new private output directory}")
reference="$root/.reference/junkyard-index"
pin=$(jq -er '.references[] | select(.name == "junkyard-index") | .revision' "$root/references.lock.json")
test "$(git -C "$reference" rev-parse HEAD)" = "$pin"
git -C "$reference" diff --quiet HEAD
mkdir -m 700 -- "$output"
cd "$reference"
for code in eagle linders chuckran ace-st-paul chucks higgins stroud; do
  bun run - "$output" "$code" < "$root/scripts/rewrite/urgiis-active-golden.mjs"
done
