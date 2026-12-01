#!/usr/bin/env bash
# Trusted workstation only. The short-lived registry login applies to the account.
# Limit this operation to one project repository and one release tag.
set +x
set -euo pipefail
umask 077
mode=publish
if [[ ${1:-} == --delete ]]; then
  mode=delete
else
  archive=${1:?Pass the verified OCI archive or --delete}
fi
expected=${2:?Pass its independently recorded sha256 manifest digest}
origin=registry.cloudflare.com
repository="$origin/2eb48085dd191ee2016d4a0d28498a68/junkyard-index-stricker-canary"
tag=synthetic-v1
if [[ $# != 2 || ! "$expected" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo 'Pass the expected sha256 release digest.' >&2
  exit 1
fi
if [[ "$mode" == publish && "$(python3 "$(dirname "$0")/image-digest.py" "$archive")" != "$expected" ]]; then
  echo 'The archive differs from the expected Stricker release digest.' >&2
  exit 1
fi
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export REGCTL_CONFIG="$scratch/registry.json"
if ! jq -se --arg host "$origin" '
  if length != 1 then error("invalid input") else .[0] end
  | (.username // .user) as $user | .password as $pass
  | select(($user | type == "string" and length > 0) and ($pass | type == "string" and length > 0))
  | {incDockerCred:false,incDockerCert:false,hosts:{($host):{tls:"enabled",hostname:$host,user:$user,pass:$pass}}}
' > "$REGCTL_CONFIG" 2>/dev/null; then
  echo 'Supply one short-lived registry username/password JSON object on stdin.' >&2
  exit 1
fi
published() { regctl manifest head --require-digest "$1" 2>"$scratch/error"; }
absent() { grep -qiE '(HTTP 404|status[^:]*: 404|404 Not Found|manifest unknown|name unknown)' "$scratch/error"; }
if previous=$(published "$repository:$tag"); then
  if [[ "$previous" != "$expected" ]]; then
    echo 'The existing Stricker tag has another digest. Inspect the release before changing it.' >&2
    exit 1
  fi
elif absent; then
  previous=
else
  echo 'Stricker registry lookup failed. Verify the short-lived login and repository access.' >&2
  exit 1
fi
if [[ "$mode" == delete ]]; then
  # Wrangler deletes by tag. A digest DELETE can remove all tags that share it.
  if [[ -n "$previous" ]]; then
    jq -r --arg host "$origin" '.hosts[$host] | "header = \"Authorization: Basic " + ((.user + ":" + .pass) | @base64) + "\""' "$REGCTL_CONFIG" > "$scratch/curl"
    endpoint="https://$origin/v2/${repository#*/}/manifests/$tag"
    status=$(curl -q --config "$scratch/curl" --proto '=https' --silent --show-error \
      --request DELETE --header "If-Match: \"$expected\"" --header 'Accept: application/vnd.oci.image.manifest.v1+json' \
      --output /dev/null --write-out '%{http_code}' "$endpoint")
    if [[ ! "$status" =~ ^2[0-9][0-9]$ ]]; then
      echo "Stricker tag deletion returned HTTP $status. Inspect the canary tag before retrying." >&2
      exit 1
    fi
  fi
  if published "$repository:$tag" >/dev/null || ! absent; then
    echo 'The registry did not confirm removal of the Stricker release tag.' >&2
    exit 1
  fi
  if published "$repository@$expected" >/dev/null; then
    echo 'Release tag absent. Manifest still readable by digest.'
  elif absent; then
    echo 'Release tag and manifest digest absent.'
  else
    echo 'Release tag absent. Registry digest lookup failed.' >&2
    exit 1
  fi
  exit 0
fi
if [[ -z "$previous" ]]; then
  if ! regctl image import "$repository:$tag" "$archive" > /dev/null 2>"$scratch/error"; then
    echo 'Stricker registry upload failed. Verify repository permissions and retry with the same archive.' >&2
    exit 1
  fi
fi
if [[ "$(published "$repository:$tag")" != "$expected" || "$(published "$repository@$expected")" != "$expected" ]]; then
  echo 'The registry did not confirm the expected digest by both tag and digest.' >&2
  exit 1
fi
printf '%s@%s\n' "$repository" "$expected"
