#!/usr/bin/env bash
set -euo pipefail
archive=$(realpath -- "${1:?Pass the production public-page archive}")
output=$(realpath -m -- "${2:?Pass a new private output filename}")
repo=$(git rev-parse --show-toplevel)
revision=$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).references.find(ref => ref.name === "junkyard-index").revision)' "$repo/references.lock.json")
cd "$repo/.reference/junkyard-index"
test "$(git rev-parse HEAD)" = "$revision"
git diff --quiet HEAD -- src/lib
umask 077
scratch=$(mktemp)
trap 'rm -f -- "$scratch"' EXIT
python - "$archive" "$scratch" <<'PY'
import collections, gzip, hashlib, json, pathlib, sys
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

archive = pathlib.Path(sys.argv[1])
manifest = json.loads((archive / "manifest.json").read_bytes())
counts = collections.Counter()
pages = 0
class Anchors(HTMLParser):
    def handle_starttag(self, tag, attrs):
        if tag != "a":
            return
        href = dict(attrs).get("href")
        if not href:
            return
        target = urlsplit(urljoin(self.base, href))
        if target.scheme == "https" and target.netloc == "junkyardindex.com" and target.path == "/search":
            counts["/search" + ("?" + target.query if target.query else "")] += 1

for row in manifest:
    if row["origin"] != "https://junkyardindex.com":
        sys.exit("Expected the production public archive.")
    name = hashlib.sha256(row["path"].encode()).hexdigest()[:20]+".gz"
    if row["file"] != name:
        sys.exit("Public archive filename does not match its path.")
    body = gzip.decompress((archive / name).read_bytes())
    if hashlib.sha256(body).hexdigest() != row["sha256"]:
        sys.exit("Public archive body digest differs.")
    if row["kind"] != "page" or row["status"] != 200:
        continue
    parser = Anchors()
    parser.base = row["origin"] + row["path"]
    parser.feed(body.decode("utf-8"))
    parser.close()
    pages += 1
if not any("?" in url for url in counts):
    sys.exit("Archive contains no filtered search links.")
pathlib.Path(sys.argv[2]).write_text(json.dumps({"pages":pages,"counts":sorted(counts.items())}))
PY
bun run - "$scratch" "$output" "$revision" <<'JS'
import { writeFile } from "node:fs/promises";
import { SearchUrl } from "./src/lib/search-url.ts";
const [file, output, revision] = process.argv.slice(2);
const {pages,counts} = await Bun.file(file).json();
const knownYards = [...new Set(counts.flatMap(([href]) => new URL(href,"https://junkyardindex.com").searchParams.getAll("yards[]")))];
const records = counts.map(([href, occurrences]) => {
  const params = new URL(href,"https://junkyardindex.com").searchParams;
  const parsed = SearchUrl.parse(params, knownYards);
  return {href, occurrences, parsed, canonical:SearchUrl.format("/search",parsed)};
});
await writeFile(output, JSON.stringify({revision,pages,knownYards,records})+"\n",{flag:"wx",mode:0o600});
console.log(pages,"production pages;",records.length,"distinct URLs;",counts.reduce((sum,[,n])=>sum+n,0),"search links");
JS
