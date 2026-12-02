"""Seal a private day export from independently collected ordinary records."""

import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile

SHA = re.compile(r"[0-9a-f]{64}")


def encode(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def seal(root):
    source = json.loads((root / "source-run.json").read_bytes())
    comparison = json.loads((root / "ordinary-publication.json").read_bytes())
    run_id = source["run_id"]
    if (
        source["id"] != run_id + ":row52"
        or source["source"] != "row52"
        or source["status"] != "success"
        or source["acceptance_status"] != "accepted"
        or comparison["runId"] != run_id
    ):
        raise ValueError("Export does not identify one accepted ordinary Row52 run.")
    if not {"started_at", "commit_started_at", "inventory_published_at"} <= source.keys():
        raise ValueError("Export the enclosing ingestion run's start, commit claim and inventory publication.")
    started = source["started_at"]
    claim = source["commit_started_at"]
    commit = started if claim is None else claim
    published = source["inventory_published_at"]
    if (any(type(t) is not int for t in (started, commit, published))
            or not 0 <= started <= commit <= published
            or (started, published) != (comparison["startedAt"], comparison["publishedAt"])):
        raise ValueError("Row52 publication times disagree with the enclosing accepted run.")
    day = datetime.fromtimestamp(started / 1000, timezone.utc).date().isoformat()
    cursor = json.loads(source["next_cursor"])
    if not isinstance(cursor, dict) or cursor.get("source", source["source"]) != "row52":
        raise ValueError("Terminal cursor belongs to another source.")
    # The ordinary serializer stores the source discriminator on the accepted row.
    cursor.setdefault("source", source["source"])
    receipt = cursor.get("nativeReceipt")
    if not isinstance(receipt, dict):
        raise ValueError("The accepted Row52 cursor has no native checkpoint receipt. Retain a fresh ordinary run.")
    tail = receipt["sha256"]
    ordinal = receipt["ordinal"]
    if type(ordinal) is not int or not 0 <= ordinal < 4096:
        raise ValueError("Invalid Row52 checkpoint count.")
    chain = []
    pin = tail
    for index in range(ordinal, -1, -1):
        if not isinstance(pin, str) or not SHA.fullmatch(pin):
            raise ValueError("Invalid Row52 checkpoint digest.")
        body = (root / "checkpoints" / (pin + ".json")).read_bytes()
        chunk = json.loads(body)
        if (digest(body) != pin or chunk["ordinal"] != index or chunk["runId"] != run_id
                or chunk["source"] != "row52" or chunk["day"] != day):
            raise ValueError("Row52 checkpoint differs from the winning source cursor.")
        chain.append(pin)
        pin = chunk["previous"]
    if pin is not None:
        raise ValueError("The first Row52 checkpoint has an unexpected predecessor.")
    yards = []
    for yard in comparison["yards"]:
        vins = sorted(yard["presentVins"])
        if len(vins) != len(set(vins)) or any(not isinstance(v, str) or not v.isascii() for v in vins):
            raise ValueError("Invalid or repeated VIN in the ordinary present-inventory export.")
        yards.append({"code": yard["code"], "disposition": yard["disposition"], "accepted": len(vins),
                     "presentVinSha256": digest(encode(vins))})
    identity = {"version": 1, "source": "row52", "day": day, "runId": run_id}
    manifest = encode({
        **identity, "sourceRunId": source["id"], "startedAt": started, "commitStartedAt": commit,
        "publishedAt": comparison["publishedAt"], "prior": comparison["prior"],
        "counts": {"pages": source["pages_processed"], "processed": source["vehicles_processed"],
                   "unique": source["unique_vehicles"], "duplicates": source["duplicate_vehicles"],
                   "rejected": source["rejected_vehicles"]},
        "yards": yards, "chunks": chain[::-1], "trafficSha256": digest((root / "traffic.json").read_bytes()),
    })
    authority = encode({"head": {**identity, "manifestSha256": digest(manifest)},
                        "sourceRun": {"id": source["id"], "runId": run_id, "source": "row52",
                                      "status": source["status"], "acceptanceStatus": source["acceptance_status"],
                                      "nextCursor": cursor}})
    # Write the authority last. A retry may finish an interrupted identical seal.
    for name, value in [("manifest.json", manifest), ("authority.json", authority)]:
        path = root / name
        with NamedTemporaryFile(dir=root, delete=False) as staged:
            temporary = Path(staged.name)
            try:
                staged.write(value)
                staged.flush()
                os.fsync(staged.fileno())
                try:
                    os.link(temporary, path)
                except FileExistsError:
                    if path.read_bytes() != value:
                        raise ValueError(f"Existing {name} differs. Use a fresh export directory.") from None
            finally:
                temporary.unlink(missing_ok=True)
    return digest(manifest)


if __name__ == "__main__":
    print(seal(Path(sys.argv[1])))
