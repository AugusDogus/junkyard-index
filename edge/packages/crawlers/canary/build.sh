#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
context=dist/stricker-canary
mkdir -p "$context"
bun build canary/server.ts --target=bun --format=esm --outfile="$context/server.mjs"
cp canary/Dockerfile "$context/Dockerfile"
printf '%s\n' '*' '!server.mjs' '!Dockerfile' > "$context/.dockerignore"
