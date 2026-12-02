"""Derive passive Row52 counts and exact route candidates from a closed private export."""
import hashlib
import json
import re
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path


HOST = "host:api.row52.com"
STACKS = ("vercel", "cloudflare")
EMPTY_HASH = hashlib.sha256(b"").hexdigest()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def millis(iso):
    value = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    require(value.utcoffset() == timedelta(0), "Expected UTC timestamps.")
    return int(value.timestamp() * 1000)


def derive(day, roster, ledger, captures):
    start = millis(day + "T00:00:00Z")
    end = start + 86_400_000
    start_label = datetime.fromtimestamp(start / 1000, timezone.utc).date().isoformat()
    require(start_label == day and millis(ledger["start"]) == start
            and millis(ledger["end"]) >= end and ledger["readAt"] >= millis(ledger["end"]),
            "Native ledger does not cover the closed dispatch day and delivery drain.")
    physical = {r["code"]: r["physical"] for r in roster}
    require(len(physical) == len(roster) > 0 and all(re.fullmatch(r"[1-9]\d*", c)
            and re.fullmatch(r"yard:.+", s) for c, s in physical.items()),
            "Physical Row52 roster is empty or ambiguous.")
    require(not any(a["source"] != "row52" and a["yard_scope"] in physical.values()
                    for a in ledger["aliases"]), "The roster has cross-provider dispatch aliases.")
    counts = Counter()
    for stack in STACKS:
        capture = captures[stack]
        require(capture["stack"] == stack and millis(capture["from"]) == start
                and millis(capture["until"]) == millis(ledger["end"]), "Dispatch interval mismatch.")
        reports = set()
        for entry in capture["reports"]:
            report = entry["report"]
            key = (report["source"], report["id"])
            require(report["stack"] == stack and key not in reports, "Foreign or repeated dispatch report.")
            reports.add(key)
            for row in report["rows"]:
                if row["utcDay"] != start // 86_400_000 or row["outcome"]["kind"] == "cached":
                    continue
                if row["host"] != "api.row52.com":
                    require(report["source"] != "row52", "Unclassified Row52 origin in the dispatch report.")
                    continue
                require(report["source"] == "row52" and type(row["count"]) is int and row["count"] > 0,
                        "Unknown source or invalid count on the Row52 host.")
                counts[(HOST, stack)] += row["count"]
    require(counts[(HOST, "cloudflare")] == 0 and counts[(HOST, "vercel")] > 0,
            "Passive Row52 windows require ordinary dispatches and zero candidate dispatches.")
    require(not any(start <= millis(a["admitted_at"]) < end and (a["host_scope"] == HOST
                or a.get("source") == "row52" or a.get("yard_scope") in physical.values())
                for a in ledger["attempts"]),
            "An admitted Row52 attempt appeared during passive observation.")
    attempts = set()
    targets = {}
    for row in ledger["observations"]:
        identity, witness = row["identity"], row["witness"]
        if not start <= witness["sentAt"] < end:
            continue
        group = identity["localYards"]
        target = identity["targetSha256"]
        attempt = identity["attemptId"]
        require(identity["stack"] == "vercel" and identity["source"] == "row52"
                and identity["method"] == "GET" and identity["requestBodySha256"] == EMPTY_HASH
                and attempt not in attempts and re.fullmatch(r"[a-f0-9]{64}", target)
                and len(group) <= 19 and group == sorted(set(group)) and set(group) <= physical.keys(),
                "Unknown physical group, repeated attempt or unsupported passive target.")
        require(targets.setdefault(target, group) == group, "One target named different yard groups.")
        attempts.add(attempt)
        for scope in {physical[c] for c in group}:
            counts[(scope, "vercel")] += 1
    require(len(attempts) == counts[(HOST, "vercel")],
            "Native observations do not account for all independent ordinary host dispatches.")
    return {
        "window": {"from": start, "until": end, "closedAt": ledger["readAt"], "unattributed": 0,
                   "scopes": [{"scope": scope, **{s: counts[(scope, s)] for s in STACKS}}
                              for scope in sorted({HOST, *physical.values()})]},
        "observedRouteCandidates": [{"source": "row52", "host_scope": HOST, "method": "GET",
                                     "request_body_sha256": EMPTY_HASH, "target_sha256": target,
                                     "local_yards": targets[target]} for target in sorted(targets)],
    }


if __name__ == "__main__":
    directory, day, roster_file = sys.argv[1:]
    root = Path(directory)
    read = lambda path: json.loads(path.read_bytes())
    result = derive(day, read(Path(roster_file))["routes"], read(root / "ledger.json"),
                    {stack: read(root / (stack + ".json")) for stack in STACKS})
    print(json.dumps(result, separators=(",", ":")))
