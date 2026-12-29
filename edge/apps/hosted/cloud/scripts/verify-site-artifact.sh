#!/usr/bin/env bash
set -euo pipefail

cd "${JUNKYARD_SITE_ARTIFACT_DIR:?Pass the unpacked release directory}"
test -s site/home/index.html
test -s site/build-data/yard-shell/index.html
test -d site/assets
test -d site/_astro
test -z "$(find site ! -type f ! -type d -print -quit)"
find site -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | cmp - site.sha256
