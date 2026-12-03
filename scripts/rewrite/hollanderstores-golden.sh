#!/usr/bin/env bash
set -euo pipefail
umask 077
mode=${1:?Pass inventory, generate, compare, source, or publisher and a private directory}
private=$(realpath -m -- "${2:?Pass a private directory outside the repository}")
repo=$(git rev-parse --show-toplevel)
ref="$repo/.reference/junkyard-index"
rev=$(jq -er '.references[] | select(.name=="junkyard-index") | .revision' "$repo/references.lock.json")
test "$(git -C "$ref" rev-parse HEAD)" = "$rev"
git -C "$ref" diff --quiet HEAD -- src
test -z "$(git -C "$ref" ls-files --others --exclude-standard -- src/server/ingestion/hollanderstores-test-fixtures)"
case "$private/" in
  "$repo/"*|"$(realpath "$ref")/"*) echo 'Use an owner-local directory outside the repository.' >&2; exit 1 ;;
esac
case "$mode" in
  inventory|generate)
    mkdir -m 700 -- "$private"
    cd "$ref"
    script=pinned
    args=("$repo" "$private" "$mode" "$rev")
    ;;
  compare|source|publisher)
    cd "$repo/edge/packages/crawlers"
    script=compare
    args=("$repo" "$private" "$rev" "$mode")
    ;;
  *) echo 'Use inventory, generate, compare, source, or publisher.' >&2; exit 2 ;;
esac
# Library exceptions can contain source rows. Keep diagnostics with the private capture.
diagnostics=$(mktemp -- "$private/$mode-XXXXXXXX.log")
if bun run - "${args[@]}" < "$repo/scripts/rewrite/hollanderstores-golden-$script.mjs" 2>"$diagnostics"; then
  if [[ ! -s "$diagnostics" ]]; then rm -- "$diagnostics"; fi
else
  echo "Hollander $mode failed. Inspect the owner-local log at $diagnostics." >&2
  exit 1
fi
