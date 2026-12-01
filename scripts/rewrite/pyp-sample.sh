#!/usr/bin/env bash
set -euo pipefail
if (( $# )); then
  echo "The sample judge accepts only pinned Riverside fixtures. Run it without arguments." >&2
  exit 2
fi
umask 077
repo=$(git rev-parse --show-toplevel)
ref="$repo/.reference/junkyard-index"
pin=$(jq -er '.references[] | select(.name=="junkyard-index") | .revision' "$repo/references.lock.json")
test "$(git -C "$ref" rev-parse HEAD)" = "$pin"
git -C "$ref" diff --quiet "$pin" -- src
native="$ref/src/server/ingestion/pyp-test-fixtures"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
oracle="$repo/scripts/rewrite/pyp-sample-oracle.mjs"
(cd "$ref" && bun run - pinned "$repo" "$native" "$work/expected.json" < "$oracle")
(cd "$repo/edge/packages/crawlers" && bun run - compare "$repo" "$native" "$work/expected.json" < "$oracle")
