"""Prepare the original Chesterfield qualification bodies for offline replay."""
import gzip
import hashlib
import json
import os
import sys
from datetime import datetime
from pathlib import Path


def read(path):
    return json.loads(path.read_text())


def sha(data):
    return hashlib.sha256(data).hexdigest()


def prepare(archive, output):
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise ValueError("Use an empty private output directory for this replay.")
    source = archive / "new-leads/chesterfield-live-current"
    policy = archive / "parallel-mt-wy-nd/chesterfield-policy"
    index = read(policy / "current-source-index.json")
    ledger = read(archive / "parallel-ut-co-ok/chesterfield-review/terminal-independent-core.json")
    # The saved absolute path was writer-local. Only the archive-relative suffix is portable.
    relative = Path(index["startFile"]).parts
    start = archive.joinpath(*relative[relative.index("coverage") + 1:]).resolve()
    if not start.is_relative_to(archive) or start.name != "application-live-inventory-start-cursor.json":
        raise ValueError("Invalid saved Chesterfield starting checkpoint path.")
    cursor = read(start)
    if (sha((source / "state.json").read_bytes()) != ledger["snapshotStateSha256"] or
            cursor["phase"] != "inventory" or cursor["queryIndex"] != 0 or cursor["rowIndex"] != 0 or cursor["seen"]):
        raise ValueError("Chesterfield archive or initial catalog checkpoint differs.")
    (output / "native").mkdir(parents=True, exist_ok=False)
    (output / "photo").mkdir()
    (output / "cursor.json").write_bytes(start.read_bytes())
    by_chunk = {}
    pages = {}
    opening = {}
    for target, entries in [(pages, index["posts"]), (opening, index["gets"])]:
        for name, entry in entries.items():
            by_chunk.setdefault(Path(entry["file"]).name, []).append((target, name, entry))
    for original in ledger["chunkHashes"]:
        name = original["file"]
        if not name.isascii() or len(name) != 10 or not name[:5].isdigit() or name[5:] != ".json":
            raise ValueError("Unexpected archive chunk name.")
        raw = (source / "chunks" / name).read_bytes()
        if sha(raw) != original["sha256"]:
            raise ValueError("Recorded chunk digest differs.")
        receipts = json.loads(raw)["receipts"]
        for row in receipts:
            if sha(row["html"].encode()) != row["sha256"]:
                raise ValueError("Original HTML digest differs.")
        for target, key, ref in by_chunk.get(name, []):
            row = receipts[ref["receiptIndex"]]
            if (row["status"] != 200 or row["method"] != ("POST" if target is pages else "GET") or
                    row["method"] != ref["method"] or row["url"] != ref["url"] or
                    row["sha256"] != ref["sha256"]):
                raise ValueError("Indexed HTML disagrees with the native response.")
            make = key.split("/")[0] if target is pages else key
            if not make.isdigit() or row["url"] != "https://chesterfieldauto.com/search-our-inventory-by-location?SelectedMake.Id=" + make:
                raise ValueError("Indexed body belongs to another Chesterfield query URL.")
            body = row["html"].encode()
            (output / "native" / (ref["sha256"] + ".html.gz")).write_bytes(gzip.compress(body, compresslevel=1, mtime=0))
            target[key] = {"bytes": len(body), "sha256": ref["sha256"]}
    if set(pages) != {q["makeId"] + "/" + q["modelId"] for q in cursor["queries"]} or len(opening) != 1:
        raise ValueError("An enumerated native query or session form has no receipt.")
    enumeration = archive / "new-leads/chesterfield-enumeration-controls"
    directory = read(enumeration / "directory-manifest.json")
    catalog_makes = {m["id"]: m["label"] for m in cursor["makes"]}
    if directory["status"] != "complete" or directory["makes"] != catalog_makes:
        raise ValueError("Independent native directory does not match the initial checkpoint.")
    if set(pages) != {make + "/" + model for make, row in directory["directories"].items() for model in row["models"]}:
        raise ValueError("The recorded native make/model scope disagrees with the indexed queries.")
    def capture_body(path, digest):
        body = path.read_bytes()
        if not body or len(body) > 8_000_000 or sha(body) != digest:
            raise ValueError("Native discovery document changed or exceeds its byte limit.")
        (output / "native" / (digest + ".html.gz")).write_bytes(gzip.compress(body, compresslevel=1, mtime=0))
        return {"bytes": len(body), "sha256": digest}
    models = {}
    for make, row in directory["directories"].items():
        if not make.isdigit() or len(make) > 6:
            raise ValueError("Unexpected native make ID.")
        models[make] = capture_body(enumeration / ("model-directory-" + make + ".html"), row["sha256"])
    fresh = archive / "new-leads/chesterfield-late-freshness-controls"
    receipt = read(fresh / "newest-receipt.json")
    if receipt["status"] != 200 or receipt["url"] != "https://chesterfieldauto.com/newest-cars" or receipt["url"] != receipt["finalUrl"]:
        raise ValueError("Original newest-car receipt is not a successful native response.")
    newest = capture_body(fresh / "newest.html", receipt["sha256"])
    if newest["bytes"] != receipt["bytes"]:
        raise ValueError("Newest-car response size disagrees with its receipt.")
    catchup = read(policy / "current-photo-catchup.json")
    if catchup["status"] != "photos_complete":
        raise ValueError("Photo archive is incomplete.")
    photos = dict(index["photos"])
    photos.update({r["blobIdentity"]: r["hash"] for r in catchup["photos"]})
    for digest in set(photos.values()):
        if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
            raise ValueError("Invalid photo address.")
        paths = [folder / (digest + ext) for folder in [source / "photos", policy / "current-photos"] for ext in [".jpg", ".png"]]
        path = next(p for p in paths if p.is_file())
        path = path.resolve(strict=True)
        if not path.is_relative_to(archive):
            raise ValueError("Preserved photo path is outside the coverage archive.")
        with path.open("rb") as photo:
            body = photo.read(4_000_001)
        if not 0 < len(body) <= 4_000_000 or sha(body) != digest:
            raise ValueError("Preserved photo exceeds its byte limits or differs from its recorded digest.")
        (output / "photo" / digest).write_bytes(body)
    reviewed = datetime.fromisoformat(read(policy / "current-connector-replay.json")["checkedAt"])
    manifest = {"catalog": {"asOfMs": round(reviewed.timestamp() * 1000), "previousAcceptedCount": None,
                "appOrigin": "https://local-current-policy.invalid", "directory": {k: cursor[k] for k in ["lower","upper","makes"]}, "queries": cursor["queries"], "controls": cursor["controls"]},
                "pages": pages, "opening": opening, "models": models, "newest": newest, "photos": photos}
    (output / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")))
    print(f"Verified {len(ledger['chunkHashes'])} chunks, {len(pages)} queries and {len(photos)} native photo owners.")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Pass the private coverage archive directory and an empty output directory.")
    os.umask(0o077)
    prepare(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
