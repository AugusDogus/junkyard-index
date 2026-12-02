#!/usr/bin/env bash
set -euo pipefail

cd "${JUNKYARD_SITE_ARTIFACT_DIR:?Pass the unpacked release directory}"
test -s site/index.html
test -s site/cars/sitemap.xml
test -s site/build-data/search-browse.json
test -d site/assets
test -d site/_astro
test -z "$(find site ! -type f ! -type d -print -quit)"
find site -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | cmp - site.sha256
