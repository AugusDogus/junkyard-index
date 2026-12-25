#!/usr/bin/env bash
# Prepares a fresh Boat machine for server.py. See docs/runbooks/boat-reader.md.
# The browser comes straight from its release: `camoucat fetch` asks GitHub's
# API, which rate-limits Boat's shared addresses.
set -euo pipefail

RELEASE=159.0-beta.48
BUILD=$RELEASE-712e6b1c
# Not ~/.cache: Boat can empty that after a longer sleep.
CACHE=$HOME/reader/cache/camoucat
BROWSER=$CACHE/browsers/official/$BUILD

sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-venv unzip \
  libgtk-3-0 libx11-xcb1 libdbus-glib-1-2 libxt6 libpci3 libasound2t64 fonts-liberation >/dev/null

mkdir -p "$HOME/reader" "$BROWSER"
python3 -m venv "$HOME/reader/venv"
"$HOME/reader/venv/bin/pip" -q install "camoucat[geoip]==0.5.12" "camoucore==0.8.3" "aiohttp==3.14.5"

curl -sfL -o /tmp/camoucat.zip \
  "https://github.com/daijro/camoucat/releases/download/v$RELEASE/camoucat-$RELEASE-lin.x86_64.zip"
echo "712e6b1c7485e040ac12b37444730c59623b79276260b99bb7c77295ac6d170b  /tmp/camoucat.zip" | sha256sum -c --quiet
unzip -qo /tmp/camoucat.zip -d "$BROWSER"
chmod +x "$BROWSER/camoucat" "$BROWSER/camoucat-bin"

# What `camoucat fetch` records about an installed browser.
cp "$HOME/reader/files/version.json" "$BROWSER/version.json"
printf '{"active_version": "browsers/official/%s"}\n' "$BUILD" >"$CACHE/config.json"
touch "$CACHE/.0.5_FLAG"
cp "$HOME/reader/files/server.py" "$HOME/reader/server.py"
