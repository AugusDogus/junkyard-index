"""Keep project-wide delivery failures before Vercel's 24-hour retention expires."""
from datetime import datetime, timezone
from hashlib import sha256
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from day_projection import PROJECT, millis, require, window

TEAM = "team_chGtHrLCr1eN8bDITt196H6s"
FILTER = '(environment:"production") AND (evidence AND (failed OR incomplete))'
HOUR = 3_600_000


def intervals(day):
    start, stop = window(day)
    bounds = [start + i * 6 * HOUR for i in range(4)] + [stop]
    return list(zip(bounds, bounds[1:]))


def iso(at):
    return datetime.fromtimestamp(at / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def request(start, stop, cursor):
    query = {"event": "vercel.log", "scope": {"ownerId": TEAM, "projectIds": [PROJECT]},
             "timeRange": {"start": iso(start), "end": iso(stop)}, "filter": FILTER,
             "select": ["projectId", "environment", "message", "truncated"], "order": "desc", "limit": 100}
    if cursor is not None:
        query["cursor"] = cursor
    return query


def inspect_page(page, start, stop, seen):
    failures = set()
    require(not page.get("meta", {}).get("excludedIntervals") and len(page["events"]) <= 100,
            "Runtime log query returned incomplete coverage")
    for event in page["events"]:
        require(event["projectId"] == PROJECT and event["environment"] == "production" and
                event["truncated"] is False and start <= millis(event["timestamp"]) <= stop,
                "Incomplete or foreign runtime log")
        # Vercel may include the upper bound. The following interval owns that timestamp.
        if millis(event["timestamp"]) == stop:
            continue
        message = event["message"]
        require("Crawl evidence configuration is incomplete" not in message, "Incomplete producer configuration")
        for occurrence in message.split("Crawl evidence delivery failed for ")[1:]:
            match = re.match(r"([A-Za-z0-9_-]+), report ([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) \(", occurrence)
            require(match, "Unidentified delivery failure")
            failures.add(match.groups())
    cursor = page["pagination"]["nextCursor"]
    require(page["pagination"]["hasMore"] == bool(cursor) and
            (not cursor or cursor not in seen and page["events"]), "Incomplete log pagination")
    return failures, cursor


def verify_segment(directory, start, stop):
    meta = json.loads((directory / "manifest.json").read_bytes())
    require((meta["version"], meta["start"], meta["stop"], meta["project"]) == (1, start, stop, PROJECT)
            and stop <= meta["completed"] < start + 24 * HOUR and 1 <= len(meta["pages"]) <= 10,
            "Wrong or expired log segment")
    failures, seen = set(), set()
    cursor = None
    for i, digest in enumerate(meta["pages"]):
        raw = (directory / f"page-{i}.json").read_bytes()
        require(sha256(raw).hexdigest() == digest, "Log page checksum differs")
        pair = json.loads(raw)
        require(pair["request"] == request(start, stop, cursor), "Log request scope or cursor differs")
        ids, cursor = inspect_page(pair["response"], start, stop, seen)
        failures.update(ids)
        require(bool(cursor) == (i + 1 < len(meta["pages"])), "Incomplete or excessive log pages")
        seen.add(cursor)
    return failures


def closed_log_failures(root, day):
    result = set()
    for start, stop in intervals(day):
        result.update(verify_segment(root / str(start), start, stop))
    return sorted(result)


def capture_segment(root, start, stop, vercel):
    target = root / str(start)
    if target.exists():
        verify_segment(target, start, stop)
        return
    now = lambda: int(datetime.now(timezone.utc).timestamp() * 1000)
    require(stop <= now() < start + 24 * HOUR, "Log interval has not closed or has expired")
    tmp = Path(tempfile.mkdtemp(dir=root, prefix=".log-"))
    pages, seen = [], set()
    cursor = None
    for i in range(10):
        query = request(start, stop, cursor)
        response = subprocess.check_output([vercel, "api", "/v1/observability/events?teamId=" + TEAM,
            "-X", "POST", "--input", "-", "--raw", "-H", "x-vercel-observability-query-reason: cli/logs-runtime",
            "--scope", "augies-projects"], input=json.dumps(query).encode(), timeout=40)
        require(len(response) <= 1024**2, "Oversized log metadata page")
        page = json.loads(response)
        raw = json.dumps({"request": query, "response": page}, separators=(",", ":")).encode()
        (tmp / f"page-{i}.json").write_bytes(raw)
        pages.append(sha256(raw).hexdigest())
        _, cursor = inspect_page(page, start, stop, seen)
        if not cursor:
            break
        seen.add(cursor)
    require(not cursor, "Log segment exceeded ten pages")
    receipt = {"version": 1, "project": PROJECT, "start": start, "stop": stop, "completed": now(), "pages": pages}
    (tmp / "manifest.json").write_text(json.dumps(receipt))
    verify_segment(tmp, start, stop)
    tmp.rename(target)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("day")
    p.add_argument("root", type=Path)
    p.add_argument("vercel")
    a = p.parse_args()
    os.umask(0o077)
    a.root.mkdir(mode=0o700, exist_ok=True)
    with (a.root / "capture.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        errors = []
        for start, stop in intervals(a.day):
            if stop > datetime.now(timezone.utc).timestamp() * 1000:
                continue
            try:
                capture_segment(a.root, start, stop, a.vercel)
            except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
                errors.append(f"{iso(start)}: {type(exc).__name__}")
        if errors:
            raise RuntimeError("Missing verified log slices at " + ", ".join(errors))
