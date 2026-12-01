#!/usr/bin/env bash
# Run the archived opening and closing through the parser under Cloudflare Basic limits.
set -euo pipefail
umask 077
if [[ $# != 2 || ! $2 =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo 'Pass a private golden directory and the immutable local Docker image ID (sha256:...).' >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
id=$(docker run --detach --pull=never --network none --user bun --read-only \
  --cpus .25 --memory 1g --memory-swap 1g "$2")
[[ $id =~ ^[0-9a-f]{64}$ ]]
trap 'docker rm --force "$id" >/dev/null' EXIT
docker exec "$id" bun -e '
  if (process.getuid() === 0) throw Error("Expected non-root parser");
  for (let i = 0; i < 60; i++) {
    const response = await fetch("http://127.0.0.1:8080/ready", {redirect:"error", signal:AbortSignal.timeout(1000)}).catch(() => null);
    if (response?.status === 200) process.exit(0);
    await Bun.sleep(250);
  }
  throw Error("Stricker parser did not become ready");
'
HOLLANDER_STRICKER_CONTAINER_ID=$id bash "$here/hollanderstores-golden.sh" source "$1"
