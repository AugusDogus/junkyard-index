#!/usr/bin/env bash
set -euo pipefail
umask 077
archive=$(realpath -m -- "${1:?Pass the destination OCI archive path}")
if [[ -e "$archive" || -e "$archive.digest" ]]; then
  echo 'Use a fresh archive path so a previous release remains intact.' >&2
  exit 1
fi
cd "$(dirname "$0")"
scratch=$(mktemp -d -- "$(dirname "$archive")/.stricker-image-XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
bash build.sh >&2
docker buildx build --platform linux/amd64 --network none --provenance=false --sbom=false \
  --build-arg SOURCE_DATE_EPOCH=0 -t junkyard-index-stricker-canary:synthetic-v1 \
  --output "type=oci,dest=$scratch/image.tar,rewrite-timestamp=true" ../dist/stricker-canary >&2
python3 image-digest.py "$scratch/image.tar" > "$scratch/digest"
# Each link atomically refuses any concurrently published file.
ln -- "$scratch/image.tar" "$archive"
ln -- "$scratch/digest" "$archive.digest"
cat "$archive.digest"
