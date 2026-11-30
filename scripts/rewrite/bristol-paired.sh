#!/usr/bin/env bash
set -euo pipefail
umask 077
archive=$(realpath -- "${1:?Pass the private Bristol crawl archive}")
repo=$(git rev-parse --show-toplevel)
scratch=$(mktemp -d)
cleanup() { rm -rf -- "$scratch"; test ! -e "$scratch"; }
trap cleanup EXIT
judge() { bun run --cwd "$repo/edge/apps/hosted/cloud" judge:bristol-paired "$@"; }
judge fixture "$archive" "$scratch/paired.json"
bash "$repo/scripts/rewrite/bristol-golden.sh" "$archive" "$scratch/legacy.json" "$scratch/paired.json"
judge judge "$archive" "$scratch/paired.json" "$scratch/legacy.json"
if [[ ${2:-} == --verify-refusals ]]; then
  for sample in stale missing wrong-url altered-bytes closing-drift; do
    case_dir="$scratch/$sample"
    mkdir "$case_dir"
    python3 - "$sample" "$archive" "$case_dir" "$scratch/paired.json" <<'PY'
import hashlib, json, pathlib, re, sys
mode, archive, out, paired = sys.argv[1:]
archive, out, paired = map(pathlib.Path, (archive, out, paired))
manifest = json.loads((archive / "manifest.json").read_text())
trace = json.loads(paired.read_text())
bodies = out / "bodies"
bodies.mkdir()
target = len(manifest) - 1
row = manifest[target]
assert any(r["url"] == row["url"] for r in manifest[:target]), "Expected a fresh closing read"
for i, r in enumerate(manifest):
    name = r["name"] + ".html"
    origin = archive / "bodies" / name
    dest = bodies / name
    if i != target or mode in ("stale", "wrong-url"):
        dest.symlink_to(origin)
    elif mode == "altered-bytes":
        raw = origin.read_bytes()
        dest.write_bytes(bytes([raw[0] ^ 1]) + raw[1:])
    elif mode == "closing-drift":
        raw = origin.read_bytes()
        hit = re.search(rb"/products/donor-vehicle-[a-z0-9]+(?:-[a-z0-9]+)*", raw)
        assert hit
        changed = raw.replace(hit.group(), b"/products/donor-vehicle-shared-fixture-drift")
        dest.write_bytes(changed)
        row["sha256"] = hashlib.sha256(changed).hexdigest()
        row["bytes"] = len(changed)
        trace["observations"][target].update(bytes=row["bytes"], sha256=row["sha256"])
if mode == "wrong-url":
    url = manifest[0]["url"]
    assert url != row["url"]
    row["url"] = url
    trace["observations"][target].update(url=url, finalUrl=url)
if mode == "stale":
    for r in [trace["run"], *trace["observations"]]:
        r.update(day="2026-11-14", workerRun="bristol-2026-11-14", startedAt=r["startedAt"]-86400000)
        if "completedAt" in r:
            r["completedAt"] -= 86400000
            r["dispatchedAt"] -= 86400000
(out / "paired.json").write_text(json.dumps(trace))
(out / "paired.json.run.json").symlink_to(str(paired) + ".run.json")
(out / "manifest.json").write_text(json.dumps(manifest))
(out / "expected.json").symlink_to(archive / "expected.json")
PY
    if bash "$repo/scripts/rewrite/bristol-golden.sh" "$case_dir" "$case_dir/result.json" "$case_dir/paired.json" >"$case_dir/ordinary.log" 2>&1; then
      echo "Vercel accepted the $sample observation" >&2; exit 1
    fi
    test ! -e "$case_dir/result.json"
    if judge judge "$case_dir" "$case_dir/paired.json" "$scratch/legacy.json" >"$case_dir/worker.log" 2>&1; then
      echo "Cloudflare accepted the $sample observation" >&2; exit 1
    fi
    if [[ $sample == closing-drift ]]; then
      grep -qi 'closing membership' "$case_dir/ordinary.log"
      grep -qi 'closing membership' "$case_dir/worker.log"
    else
      grep -Eq 'Paired Bristol|Shared Bristol|outside the archive' "$case_dir/ordinary.log"
      grep -Eq 'Paired Bristol receipt failed|Shared Bristol' "$case_dir/worker.log"
    fi
    echo "Both crawlers refused $sample."
  done
fi
