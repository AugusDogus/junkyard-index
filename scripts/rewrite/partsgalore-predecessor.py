"""Check a closed ordinary Detroit day against its private raw evidence. No network or writes."""

import argparse
import hashlib
import json
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from uuid import UUID

SOURCE = "partsgalore"
YARD = "PG-DETROIT"
HOST = "parts-galore.com"
URL = "https://parts-galore.com/inventory/"
DELIVERY_DRAIN = timedelta(seconds=800)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read(path):
    return json.loads(path.read_bytes())


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def members(rows):
    return sorted((r["vin"], r["location_code"], r["year"], r["stock_number"])
                  for r in rows if r["source"] == SOURCE)


def predecessor(root, target, now):
    day = (target - timedelta(days=1)).isoformat()
    cutoff = datetime.combine(target, time.min, timezone.utc)
    drain = cutoff + DELIVERY_DRAIN
    require(drain <= now, f"{day} UTC delivery window has not closed")
    traffic_file = root / f"traffic-{day}.json"
    traffic = read(traffic_file)
    proof = traffic["sources"][SOURCE]
    require((traffic["day"], proof["host"], proof["yard"], proof["observedVercelGets"],
             proof["observedCloudflareGets"], proof["starts"]) == (day, HOST, YARD, 1, 0, 1),
            "original single Vercel dispatch was not proven")
    run = str(UUID(proof["legacy"]))
    lane = root / f"{SOURCE}-{run}"
    custody = read(lane / "custody.json")
    history = read(lane / "native/result.json")
    require((custody["day"], custody["source"], custody["legacyRunId"], custody["workflow"],
             custody["sha256"], digest(lane / "winning.json.gz")) ==
            (day, SOURCE, run, proof["workflow"], proof["custodySha256"], proof["custodySha256"]),
            "retained winning checkpoint differs from the traffic close")
    require((history["day"], history["source"], history["run"], history["workflow"], history["step"],
             history["deployment"], history["starts"], history["sha256"]) ==
            (day, SOURCE, run, proof["workflow"], proof["step"], proof["deployment"], 1, custody["sha256"]),
            "original workflow history differs from the traffic close")
    require(set(history["files"]) == {proof["workflow"] + suffix for suffix in ("-steps.original.json", "-events.original.json")},
            "ordinary source is missing original step or event history")
    for name, sha in history["files"].items():
        require(Path(name).name == name and digest(lane / "native" / name) == sha,
                "original workflow history hash differs")
    prefix = f"archive/{SOURCE}/{day}/{run}"
    manifest_sha = custody["manifestSha256"]
    require(custody["manifestKey"] == f"{prefix}/manifest/{manifest_sha}", "wrong manifest key")
    manifest_file = lane / "sealed" / custody["manifestKey"]
    require(digest(manifest_file) == manifest_sha, "sealed manifest hash differs")
    manifest = read(manifest_file)
    document = manifest["document"]
    require(custody["documentKey"] == f"{prefix}/document/{document['sha256']}", "wrong document key")
    body = lane / "sealed" / custody["documentKey"]
    require((manifest["day"], manifest["source"], manifest["legacyRunId"], manifest["sourceRunId"],
             document["url"], document["status"], document["bytes"], document["sha256"]) ==
            (day, SOURCE, run, run + ":" + SOURCE, URL, 200, body.stat().st_size, digest(body)),
            "original Detroit inventory body or source identity differs")
    matches = []
    utc_day = (date.fromisoformat(day) - date(1970, 1, 1)).days
    for stack in ("vercel", "cloudflare"):
        export = traffic["exports"][stack]
        path = Path(export["path"])
        require(digest(path) == export["sha256"], f"{stack} raw traffic hash differs")
        raw = read(path)
        require(raw["stack"] == stack and len(raw["reports"]) == export["reports"] and
                instant(raw["from"]) == cutoff - timedelta(days=1) and instant(raw["until"]) == drain,
                f"{stack} traffic bounds differ from the UTC day and delivery window")
        for item in raw["reports"]:
            report = item["report"]
            for row in report["rows"]:
                host = row["host"].lower().rstrip(".").removeprefix("www.")
                if row["utcDay"] == utc_day and (host == HOST or row.get("yard") == YARD or report["source"] == SOURCE):
                    matches.append((stack, report["source"], report["id"], row))
    require(matches == [("vercel", SOURCE, proof["report"], {"utcDay": utc_day, "host": HOST, "yard": YARD,
            "transport": "http", "outcome": {"kind": "response", "status": 200, "challenge": False}, "count": 1})],
            "raw exports contain missing, ambiguous or additional Detroit traffic")

    snapshots = [(instant(read(p)["at"]), p.parent) for p in root.glob(f"snapshot-{day}-*/ledger.private.json")]
    require(snapshots, "missing post-close inventory snapshot")
    at, snap = max(snapshots)
    require(drain <= at <= now and at.date() == target, "latest inventory snapshot must follow the delivery window")
    state = read(snap / "ledger.private.json")
    summary = read(snap / f"{SOURCE}.json")
    winner = next(r for r in state["accepted"] if r["source"] == SOURCE)
    inventory = read(snap / "inventory.private.json")
    private = next(r for r in inventory["parallel"]["census"] if r["source"] == SOURCE)
    receipt = private["receipt"]
    count = manifest["accepted"]
    require(count >= 500 and state["activeCommit"] == 0 and summary["targetDay"] == day and
            summary["matchingInventory"] is True and summary["matchingReceipt"] is True and
            (winner["day"], winner["runId"], winner["workflowRunId"], winner["pages"],
             winner["accepted"], winner["publishedAt"]) ==
            (day, run, proof["workflow"], 1, count, manifest["ordinaryClock"]["publishedAt"]),
            "latest accepted ordinary run is not a stable matching publication")
    require((private["day"], receipt["source"], receipt["day"], receipt["runId"], receipt["yards"],
             receipt["closureSha256"], receipt["accepted"], private["clock"]) ==
            (day, SOURCE, day, private["run_id"], 1, manifest_sha, count, manifest["ordinaryClock"]),
            "native accepted census differs from the ordinary release")
    cars = members(inventory["incumbent"])
    require(len(cars) == len({v[0] for v in cars}) == count and {v[1] for v in cars} == {YARD}
            and cars == members(inventory["parallel"]["cars"]), "Detroit inventory membership differs")
    return {"result": "closed-predecessor-verified", "eligibleForEnrollment": False,
            "targetDay": target.isoformat(), "predecessorDay": day, "accepted": count,
            "vercelGets": 1, "cloudflareGets": 0, "coverageSha256": digest(traffic_file),
            "previousRunId": private["run_id"], "previousDigest": manifest_sha,
            "previousPublishedAt": winner["publishedAt"], "previousAccepted": count,
            "outstanding": "Verify current release pins, signed-off browser coverage, sender drain, pause and unused budgets."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("target_day", type=date.fromisoformat)
    args = parser.parse_args()
    try:
        print(json.dumps(predecessor(args.evidence, args.target_day, datetime.now(timezone.utc))))
    except (OSError, ValueError, KeyError, TypeError, StopIteration) as error:
        print(json.dumps({"result": "hold", "eligibleForEnrollment": False, "reason": str(error)}))
        raise SystemExit(1)
