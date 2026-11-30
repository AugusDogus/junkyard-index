"""Verify native Lambert and Norb's request receipts from the November 16 census offline."""
import argparse
import gzip
import hashlib
import json
import re
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit


HOSTS = {"lambert": "www.lambertsalvage.com", "norbs": "norbsauto.com"}
FIXTURE = (Path(__file__).resolve().parents[2] / "src/server/ingestion/urgiis-test-fixtures"
           / "fresh-census-requests.jsonl.gz")
PIN = "d641060e259d72604ac24956a8ded76b87e459041b4b6a09de6b0a28f9f2bbbd"
SAFE_HEADERS = {"content-type", "cache-control", "server", "cf-cache-status"}
PRIVATE_FIELDS = {"body", "headers", "remoteIp"}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def selected(rows):
    groups = {code: [] for code in HOSTS}
    for row in rows:
        code = row["tenant"]
        url = urlsplit(row["url"])
        if code not in HOSTS and url.hostname not in HOSTS.values():
            continue
        if code not in HOSTS or url.scheme != "https" or url.netloc != HOSTS[code]:
            raise ValueError(f"Ledger URL and tenant disagree for {code}")
        groups[code].append(row)
    for group in groups.values():
        group.sort(key=lambda row: row["startedAt"])
    return groups


def native_file(root, name, suffix):
    if not isinstance(name, str) or not re.fullmatch(r"[0-9]+\." + suffix, name):
        raise ValueError(f"Invalid native {suffix} filename")
    path = root / name
    if path.is_symlink():
        raise ValueError(f"Native {suffix} file is a symlink")
    return path


def verify_receipt(root, row, pinned, seen):
    fields = {k: v for k, v in row.items() if k not in PRIVATE_FIELDS}
    expected = {k: v for k, v in pinned.items() if k not in {"responseHeaders", "sha256"}}
    if fields != expected:
        raise ValueError(f"Attempt differs from pinned metadata at {pinned['startedAt']}")
    headers = native_file(root, row["headers"], "headers")
    if headers.name in seen:
        raise ValueError("A native receipt is claimed by multiple attempts")
    seen.add(headers.name)
    header_bytes = headers.read_bytes()
    if row["status"] == 0:
        if (row["exit"], row["remoteIp"], row["body"], header_bytes, row["bytes"],
                pinned["sha256"], pinned["responseHeaders"]) != (6, "", None, b"", 0, None, {}):
            raise ValueError("DNS-failure receipt contains unexpected response evidence")
        return

    body = native_file(root, row["body"], "html")
    if row["exit"] != 0 or not row["remoteIp"] or body.stem != headers.stem:
        raise ValueError("Incomplete native HTTP receipt")
    raw = body.read_bytes()
    if len(raw) != row["bytes"] or digest(raw) != pinned["sha256"]:
        raise ValueError(f"Native body differs at {row['startedAt']}")
    lines = header_bytes.decode("latin-1").splitlines()
    statuses = [line.split()[1] for line in lines if line.startswith("HTTP/")]
    safe = {}
    for line in lines:
        key, _, value = line.partition(":")
        if key.lower() in SAFE_HEADERS:
            safe[key.lower()] = value.strip()
    if statuses != [str(row["status"])] or safe != pinned["responseHeaders"]:
        raise ValueError(f"Native response headers differ at {row['startedAt']}")


def timing(rows):
    pairs = list(zip(rows, rows[1:]))
    gaps = [(b["startedAt"] - a["endedAt"]) * 1000 for a, b in pairs]
    return {
        "intervals": len(gaps),
        "minimumStartToStartMs": round(min((b["startedAt"] - a["startedAt"]) * 1000
                                           for a, b in pairs), 3),
        "minimumEndToStartMs": round(min(gaps), 3),
        "endToStartBelow3500ms": sum(gap < 3500 for gap in gaps),
    }


def utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def report(root):
    fixture = FIXTURE.read_bytes()
    if digest(fixture) != PIN:
        raise ValueError("November 16 qualification receipt fixture digest differs")
    pins = selected(map(json.loads, gzip.decompress(fixture).splitlines()))
    with (root / "requests.jsonl").open() as receipts:
        actual = selected(map(json.loads, receipts))
    seen = set()
    tenants = {}
    for code, attempts in actual.items():
        for row, pin in zip(attempts, pins[code], strict=True):
            verify_receipt(root, row, pin, seen)
        http = [row for row in attempts if row["status"]]
        pages = [row for row in pins[code] if row["status"] == 200
                 and not row["label"].startswith("bin-proof-")]
        with (root / f"{code}-census.jsonl").open() as graph:
            for page, original in zip(pages, map(json.loads, graph), strict=True):
                if page["url"] != original["url"] or page["sha256"] != digest(original["html"].encode()):
                    raise ValueError(f"{code} graph differs at {page['startedAt']}")
        tenants[code] = {
            "firstAttemptUtc": utc(attempts[0]["startedAt"]),
            "lastAttemptEndUtc": utc(attempts[-1]["endedAt"]),
            "attempts": len(attempts),
            "httpResponses": len(http),
            "httpStatuses": dict(Counter(row["status"] for row in http)),
            "dnsFailures": len(attempts) - len(http),
            "retryAttempts": sum(row["label"].rsplit("-", 1)[1] != "1" for row in attempts
                                 if not row["label"].startswith("bin-proof-")),
            "binProofResponses": sum(row["label"].startswith("bin-proof-") for row in http),
            "censusGraphPages": len(pages),
            "storedDecodedBodyBytes": sum(row["bytes"] for row in http),
            "attemptTiming": timing(attempts),
            "httpResponseTiming": timing(http),
        }
    return {"receiptFixtureSha256": PIN, "tenants": tenants}


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("archive", type=Path, help="Private jyi-urg-qualify directory")
    try:
        print(json.dumps(report(args.parse_args().archive), indent=2))
    except (KeyError, OSError, TypeError, ValueError) as error:
        sys.exit(f"URG archive verification failed: {error}")
