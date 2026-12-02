#!/usr/bin/env bash
set -euo pipefail
profile=$(mktemp -d)
"${CHROME_BIN:-google-chrome}" --headless --disable-dev-shm-usage --disable-background-networking \
  --disable-component-update --no-first-run --no-default-browser-check --host-resolver-rules='MAP * ~NOTFOUND' \
  --remote-debugging-port=0 --user-data-dir="$profile" about:blank >"$profile/log" 2>&1 &
chrome_pid=$!
cleanup() {
  kill "$chrome_pid" 2>/dev/null || true
  wait "$chrome_pid" 2>/dev/null || true
  rm -rf -- "$profile"
}
trap cleanup EXIT
for ((i=0;i<100;i++)); do
  [[ -s "$profile/DevToolsActivePort" ]] && break
  kill -0 "$chrome_pid" || { cat "$profile/log" >&2; exit 1; }
  sleep 0.1
done
mapfile -t cdp < "$profile/DevToolsActivePort"
TEST_PROVIDER_BROWSER="ws://127.0.0.1:${cdp[0]}${cdp[1]}" bun run verify:provider-links
