"""Trusted operator acquisition. Raw records and production access stay on the operator."""
import argparse
from datetime import datetime, timezone
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from day_projection import BUCKET, CHUNK, PROJECT, millis, project, require, window

TEAM = "team_chGtHrLCr1eN8bDITt196H6s"
SOURCE = "chasencars"
os.umask(0o077)


def store(path, value):
    with path.open("x") as target:
        json.dump(value, target, separators=(",", ":"), allow_nan=False)


def read(path):
    return json.loads(path.read_bytes())


def iso(at):
    return datetime.fromtimestamp(at / 1000, timezone.utc).isoformat(timespec="milliseconds")


def log_failures(vercel, start, stop, dest):
    cursor = None
    cursors = set()
    failures = set()
    for index in range(10):
        query = {"event": "vercel.log", "scope": {"ownerId": TEAM, "projectIds": [PROJECT]},
                 "timeRange": {"start": iso(start), "end": iso(stop)},
                 "filter": '(environment:"production") AND (("Crawl evidence delivery failed") OR ("Crawl evidence configuration is incomplete"))',
                 "select": ["projectId", "environment", "message", "truncated"],
                 "limit": 100, "order": "desc"}
        if cursor:
            query["cursor"] = cursor
        response = subprocess.run([vercel, "api", "/v1/observability/events?teamId=" + TEAM,
            "-X", "POST", "--input", "-", "--raw", "-H", "x-vercel-observability-query-reason: cli/logs-runtime",
            "--scope", "augies-projects"], input=json.dumps(query).encode(),
            stdout=subprocess.PIPE, check=True, timeout=40)
        require(len(response.stdout) <= 1024**2, "Oversized log metadata page")
        page = json.loads(response.stdout)
        store(dest / f"log-{index}.json", page)
        require(not page.get("meta", {}).get("excludedIntervals") and len(page["events"]) <= 100,
                "Runtime log query excluded part of the interval")
        for event in page["events"]:
            require(event["projectId"] == PROJECT and event["environment"] == "production" and
                    event["truncated"] is False and start <= millis(event["timestamp"]) < stop,
                    "Incomplete or foreign runtime log")
            message = event["message"]
            require("Crawl evidence configuration is incomplete" not in message,
                    "An ordinary producer lacked evidence configuration")
            for occurrence in message.split("Crawl evidence delivery failed for ")[1:]:
                m = re.match(r"([A-Za-z0-9_-]+), report ([a-f0-9-]{36}) \(", occurrence)
                require(m, "Unidentified ordinary delivery failure")
                failures.add(m.groups())
        cursor = page["pagination"]["nextCursor"]
        require(page["pagination"]["hasMore"] == bool(cursor), "Incomplete log pagination")
        if not cursor:
            return sorted(failures)
        require(cursor not in cursors and page["events"], "Repeated or empty log cursor")
        cursors.add(cursor)
    raise ValueError("Runtime log scan exceeded ten pages")


def main():
    p = argparse.ArgumentParser()
    for name in ("day", "directory", "project", "artifacts", "profile", "bun", "vercel", "workflow"):
        p.add_argument(name)
    a = p.parse_args()
    start, stop = window(a.day)
    require(datetime.now(timezone.utc).timestamp() * 1000 >= stop, "UTC delivery horizon is open")
    project_dir = Path(a.project).resolve()
    os.chdir(project_dir)
    link = read(project_dir / ".vercel/project.json")
    require(link["orgId"] == TEAM and link["projectId"] == PROJECT, "Wrong Vercel project")
    root = Path(a.directory).resolve()
    root.mkdir(mode=0o700, exist_ok=True)
    lock = (root / "capture.lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX)
    artifacts = Path(a.artifacts)
    for name, expected in read(artifacts / "hashes.json").items():
        require(sha256((artifacts / name).read_bytes()).hexdigest() == expected, "Reader bundle changed")
    raw = root / "ordinary.json"
    if not raw.exists():
        with tempfile.TemporaryDirectory(dir=root) as temp:
            staged = Path(temp) / raw.name
            subprocess.run([a.bun, "--env-file=" + a.profile, artifacts / "r2.js", "vercel",
                            iso(start), iso(stop), staged, "--ordinary-window"],
                           env=dict(os.environ, CRAWL_REPORT_BUCKET=BUCKET), check=True, timeout=2100)
            manifest = Path(str(raw) + ".manifest.json")
            if manifest.exists():
                # Only a failed previous publication can leave this sibling without raw bytes.
                manifest.rename(root / ("partial-manifest-" + Path(temp).name + ".json"))
            os.link(str(staged) + ".manifest.json", manifest)
            os.link(staged, raw)
    dest = Path(tempfile.mkdtemp(prefix="source-", dir=root))

    def production(script, *args):
        # The provider CLI supplies production bindings. Filter before running project code.
        subprocess.run([a.vercel, "env", "run", "-e", "production", "--",
                        "/usr/bin/python3", "-I", str(Path(__file__).with_name("source_env.py")),
                        a.bun, artifacts / script, *args], check=True, timeout=240)

    production("ledger.js", a.day, dest / "runs.json")
    runs = read(dest / "runs.json")
    require(len(runs) == 1, "Cannot bind a unique overlapping Tulsa source run")
    run = runs[0]
    require(isinstance(run["workflow"], str) and re.fullmatch(r"wrun_[A-Za-z0-9_-]+", run["workflow"])
            and run["source"] == SOURCE, "Missing Tulsa workflow attachment")
    workflow = Path(a.workflow).resolve()
    require(read(workflow.parent.parent / "package.json")["version"] == "5.4.0",
            "Use the release's pinned Workflow 5.4.0 CLI")
    lists = {}
    for resource in ("steps", "events"):
        with (dest / (resource + ".json")).open("xb") as output:
            subprocess.run([workflow, "inspect", resource, "--runId", run["workflow"], "--backend", "vercel",
                "--env", "production", "--team", "augies-projects", "--project", "junkyard-index",
                "--limit", "100", "--all", "--json"], stdout=output, check=True, timeout=150)
        source = dest / (resource + ".json")
        require(source.stat().st_size <= 8 * 1024**2, "Oversized workflow metadata")
        lists[resource] = read(source)
        require(isinstance(lists[resource], list) and len(lists[resource]) <= 10000,
                "Incomplete workflow metadata list")
    roster = [s for s in lists["steps"] if s.get("stepName") == CHUNK]
    require(1 <= len(roster) <= 6 and all(s["runId"] == run["workflow"] and s["attempt"] == 1
            and s["status"] == "completed" for s in roster), "Unclosed or retried native chunk")
    store(dest / "roster.json", {"runId": run["runId"], "cursor": run["cursor"],
                                "steps": [s["stepId"] for s in roster]})
    production("receipts.js", dest / "roster.json", dest / "receipts.json")
    failures = log_failures(a.vercel, start, stop, dest)
    # The promotion owner supplies verified whole-window control-plane evidence after close.
    projected = project(a.day, raw.read_bytes(), read(Path(str(raw) + ".manifest.json")), runs,
                        lists["events"], lists["steps"], read(dest / "receipts.json"), failures,
                        read(root / "promotions.json"))
    store(dest / "numeric.json", projected)
    final = root / "numeric.json"
    if final.exists():
        require(read(final) == projected, "Two close attempts produced different projections")
    else:
        os.link(dest / "numeric.json", final)


if __name__ == "__main__":
    main()
