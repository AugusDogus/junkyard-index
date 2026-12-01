"""Certify the accepted (VIN, yard) counts of one historical Pull-A-Part run."""

import argparse
from collections import Counter
from hashlib import file_digest, sha256
import json
from pathlib import Path
import sys

SOURCE = "pullapart"
RUN = "bbf84673-9db0-4f1e-97e1-f441f2effc58"
DAY = "2026-11-30"
COUNT = 42_973
COMMIT = 1_796_024_121_324
PUBLISHED = 1_796_024_172_776
YARDS = (3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
         24, 25, 27, 29, 30, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43)

CAPTURES = {
    "inventory-reconcile-20261130T1724Z.ndjson":
        "2c8d6a7c7831f3560761bc8e0bb5757546670614bd1bd3ec1edff7bb7214d2b4",
    "pullapart-public-overlap-9ozuIAeo/accepted-pointer-receipt.json":
        "e45922098746b9b442febad2b996a95974d2a47731c5caa99d6b8e6102a3c8e9",
    "pullapart-public-overlap-9ozuIAeo/accepted-workflow-receipt.json":
        "d721b499b2c0b053b0e03dc9bf1c1d18e50121bfc1e26c5fac9b0fe0ef544469",
    "pullapart-public-overlap-9ozuIAeo/accepted-lease-receipt.json":
        "c245cf66f43a086588b2729053242203874a0ee25789522ed7fdeb4ece23d3db",
    "chain-directory-2I9pMPg9/facts.json":
        "55e8b2a6f7573db824d0ada204e6eecb94a4d685d1e18476b9ae423ad02c528d",
    "pullapart-20261130-vercel-LYYhnfAZ/yard-evidence.json":
        "9018728d3f4009dc405c0717256df71d7f75f3f574a2e211cd36438b0123a105",
}
STRIPPED_SHA256 = "5fa7416af2e8a1feab4a238b784eb5295f0f625da8570625dc609f0c5969b920"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def emit(record):
    print(json.dumps(record, separators=(",", ":"), sort_keys=True, allow_nan=False))


def verified_stream(path, expected):
    stream = path.open("rb")
    if file_digest(stream, "sha256").hexdigest() != expected:
        stream.close()
        raise ValueError(f"Unexpected SHA-256 for {path.name}")
    stream.seek(0)
    return stream


def extract(root):
    """Read original private captures only on the owner machine. Emit allowlisted fields."""
    inventory = root / "inventory-reconcile-20261130T1724Z.ndjson"
    documents = {}
    for name, checksum in CAPTURES.items():
        if name != inventory.name:
            with verified_stream(root / name, checksum) as stream:
                documents[Path(name).name] = json.load(stream)

    receipt = next(r for r in documents["accepted-pointer-receipt.json"] if r["run"]["id"] == RUN)
    lease = documents["accepted-lease-receipt.json"]["run"]
    require([lease[k] for k in ("id", "source", "stage", "status", "inventory_outcome",
                                "commit_started_at", "inventory_published_at")] ==
            [RUN, SOURCE, "released", "success", "published", COMMIT, PUBLISHED]
            and json.loads(lease["accepted_sources"]) == [SOURCE],
            "The production lease does not identify this single-source accepted commit")
    workflow = documents["accepted-workflow-receipt.json"]
    source, = receipt["source"]
    logs = documents["yard-evidence.json"]
    facts = documents["facts.json"]
    publication, = [p for p in facts["publications"] if p["source"] == SOURCE]
    checked = [[int(y["code"]), y["check"]["at"], publication["publishedAt"], y["check"]["at"] is None]
               for y in facts["yards"] if y["source"] == SOURCE]
    bounds = [[int(y), v["lowerBound"], v["upperBound"], v["exactVehicles"]]
              for y, v in logs["yardCounts"].items()]
    pairs = [[sorted(map(int, c["unobservedMakesByYard"])), c["jointVehicleResidual"]]
             for c in logs["ambiguousChunks"]]
    metadata = {
        "run": [receipt["run"][k] for k in ("id", "source", "status", "stage", "inventory_published_at")],
        "source": [source[k] for k in ("source", "status", "acceptance_status", "unique_vehicles", "pages_processed")],
        "workflow": [workflow[k] for k in ("id", "source", "status", "inventory_outcome", "inventory_published_at")],
        "checks": [[c["outcome"], c["yards"]] for c in receipt["checks"]],
        "yardClocks": sorted(checked),
        "logs": [logs[k] for k in ("utcDay", "sourceRunId", "source", "sourceUniqueVehicles",
                                    "sourceVehicles", "sourceDuplicates", "sourceRejected", "sourcePages")],
        "yardBounds": sorted(bounds),
        "jointResiduals": sorted(pairs),
    }

    with verified_stream(inventory, CAPTURES[inventory.name]) as stream:
        emit(metadata)
        later_at = None
        for line in stream:
            entry = json.loads(line)
            if entry["table"] != "vehicle":
                continue
            row = entry["row"]
            if row["source"] == SOURCE:
                emit([sha256(row["vin"].encode()).hexdigest(), int(row["location_code"]),
                      row["last_seen_at"], row["missing_since_at"], row["missing_run_count"]])
            elif later_at is None and row["last_seen_at"] > PUBLISHED:
                later_at = row["last_seen_at"]
        emit({"laterOwnerSeenAt": later_at})


def corroborate(metadata, counts):
    require(metadata["logs"] == [DAY, RUN, SOURCE, COUNT, COUNT, 0, 0, 1342],
            "Native run counters disagree")
    bounds = {yard: (low, high, exact) for yard, low, high, exact in metadata["yardBounds"]}
    require(tuple(sorted(bounds)) == YARDS, "Incomplete independent log yard roster")
    exact_yards = set()
    for yard, (low, high, exact) in bounds.items():
        require(low <= counts[yard] <= high, f"Yard {yard} violates its observed bounds")
        if exact is not None:
            require(counts[yard] == exact == low == high, f"Yard {yard} disagrees with its log total")
            exact_yards.add(yard)
    constrained = set()
    for pair, residual in metadata["jointResiduals"]:
        require(len(pair) == len(set(pair)) == 2 and not (set(pair) & (constrained | exact_yards)),
                "Ambiguous yard pair overlaps another constraint")
        require(sum(counts[y] - bounds[y][0] for y in pair) == residual,
                f"Yards {pair} disagree with their joint residual")
        constrained.update(pair)
    require(len(exact_yards) == 29 and len(constrained) == 6 and exact_yards | constrained == set(YARDS),
            "Incomplete independent corroboration")


def prove(path):
    with verified_stream(path, STRIPPED_SHA256) as stream:
        meta = json.loads(next(stream))
        require(meta["run"] == [RUN, SOURCE, "success", "released", PUBLISHED]
                and meta["source"] == [SOURCE, "success", "accepted", COUNT, 1342]
                and meta["workflow"] == [RUN, SOURCE, "success", "published", PUBLISHED],
                "Unexpected source run, acceptance or publication")
        require(meta["checks"] == [["fetched", len(YARDS)]]
                and meta["yardClocks"] == [[y, COMMIT, PUBLISHED, False] for y in YARDS],
                "Fetched yards, commit stamp or publication do not match")
        counts = Counter()
        identities = set()
        later_at = None
        for line in stream:
            record = json.loads(line)
            if isinstance(record, dict):
                require(later_at is None and set(record) == {"laterOwnerSeenAt"}, "Invalid snapshot witness")
                later_at = record["laterOwnerSeenAt"]
                continue
            vin_hash, yard, last_seen, missing_since, missing_count = record
            require(later_at is None and vin_hash not in identities and yard in YARDS, "Unexpected VIN or yard")
            identities.add(vin_hash)
            if missing_since is None and missing_count == 0:
                require(type(last_seen) is int and last_seen <= COMMIT, "Later writer touched a fresh row")
                counts[yard] += 1
        require(type(later_at) is int and later_at > PUBLISHED, "Snapshot lacks a post-publication witness")
        require(len(identities) == 43_303 and len(counts) == 35 and sum(counts.values()) == COUNT,
                "Fresh projected membership and accepted cardinality disagree")
        corroborate(meta, counts)
        emit({"source": SOURCE, "day": DAY, "runId": RUN, "sourceRunId": RUN + ":" + SOURCE,
              "publishedAt": PUBLISHED, "commitStartedAt": COMMIT, "uniqueVehicles": COUNT,
              "proofSha256": STRIPPED_SHA256,
              "yards": [{"locationId": y, "acceptedCount": counts[y]} for y in YARDS]})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("extract", "prove"))
    parser.add_argument("input", type=Path)
    args = parser.parse_args()
    try:
        (extract if args.command == "extract" else prove)(args.input)
    except (OSError, ValueError, KeyError, StopIteration, TypeError) as err:
        sys.exit(f"Pull-A-Part baseline verification failed: {err}")
