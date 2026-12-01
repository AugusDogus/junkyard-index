#!/usr/bin/env bash
# Boat only. Consume the exact tracked tree exported by the release owner.
set -euo pipefail
umask 077
archive=$(realpath -- "${1:?Pass a plain git archive of .gitignore and edge}")
release=$(realpath -m -- "${2:?Pass a fresh private release directory}")
revision=$(git get-tar-commit-id < "$archive")
mkdir -- "$release"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cd "$scratch"
git init -q
tar xf "$archive"
cd edge
bun install --frozen-lockfile
bun run check
bun run --cwd apps/hosted/cloud scripts/check-stricker-stage.ts --emit-worker "$release"
bash packages/crawlers/canary/export-image.sh "$release/stricker.oci.tar"
bash packages/crawlers/canary/check-image.sh "$release/stricker.oci.tar"
python3 apps/hosted/cloud/scripts/stricker-release.py seal "$release" "$revision"
