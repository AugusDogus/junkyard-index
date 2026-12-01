#!/usr/bin/env bash
# Boat only. Exercise the exact archive under the production image user and Basic limits.
set -euo pipefail
archive=${1:?Pass a verified Stricker OCI archive}
digest=$(python3 "$(dirname "$0")/image-digest.py" "$archive")
docker load --input "$archive" >/dev/null
image="junkyard-index-stricker-canary@$digest"
id=$(docker run --pull never --detach --network none --read-only --cpus .25 --memory 1g --memory-swap 1g "$image")
trap 'docker rm -f "$id" >/dev/null' EXIT
docker exec "$id" bun -e '
  if (process.getuid() === 0) throw new Error("The image must run as a non-root user.");
  const url = "http://127.0.0.1:8080";
  for (let attempt = 0; attempt < 20; attempt++) {
    const ready = await fetch(url + "/ready").catch(() => undefined);
    if (ready?.ok) break;
    await Bun.sleep(250);
  }
  const receipt = await fetch(url + "/verify", {method: "POST", signal: AbortSignal.timeout(105000)});
  if (!receipt.ok) throw new Error("Stricker verification returned " + receipt.status);
  console.log(await receipt.text());
' | (
  cd "$(dirname "$0")/../../../apps/hosted/cloud"
  bun -e 'import { Schema } from "effect";
    import { StrickerResult } from "./src/stricker-canary-contract.ts";
    console.log(JSON.stringify(Schema.decodeUnknownSync(StrickerResult)(await Bun.stdin.json(), {onExcessProperty:"error"})));'
)
