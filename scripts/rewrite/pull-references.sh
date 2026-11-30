#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

rows=$(jq -er '.references[] | [.name, .url, .revision] | @tsv' references.lock.json)
while IFS=$'\t' read -r name url revision; do
  [[ $name =~ ^[a-z0-9-]+$ && $revision =~ ^[0-9a-f]{40}$ ]]
  directory=".reference/$name"
  if [[ ! -e $directory ]]; then
    git init -q "$directory"
    git -C "$directory" remote add origin "$url"
  fi
  if [[ ! -d $directory/.git || $(git -C "$directory" remote get-url origin) != "$url" ]]; then
    echo "Unexpected checkout at $directory. Move it aside and rerun." >&2
    exit 1
  fi
  if [[ -n $(git -C "$directory" status --porcelain) ]]; then
    echo "Local changes in $directory. Save them before synchronizing references." >&2
    exit 1
  fi
  if ! git -C "$directory" cat-file -e "$revision^{commit}" 2>/dev/null; then
    git -C "$directory" fetch -q --depth=1 origin "$revision"
  fi
  git -C "$directory" checkout --quiet --detach "$revision"
  echo "$name $(git -C "$directory" rev-parse HEAD)"
done <<< "$rows"
