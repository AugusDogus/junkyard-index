#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
context=dist/stricker-daily
mkdir -p "$context"
bun build stricker-daily/server.ts --target=bun --format=esm --outfile="$context/server.mjs"
cp canary/Dockerfile "$context/Dockerfile"
printf '%s\n' '*' '!server.mjs' '!Dockerfile' > "$context/.dockerignore"
