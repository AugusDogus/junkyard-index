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
from day_projection import BUCKET, CHUNK, PROJECT, project, require, window
from rolling_logs import closed_log_failures
from producer_window import closed_coverage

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
    failures = closed_log_failures(root / "logs", a.day)
    coverage_file = root / "promotions.json"
    if coverage_file.exists():
        coverage = read(coverage_file)
    else:
        coverage = closed_coverage(a.day, root, dest, a.vercel, "node",
                                   workflow.parents[2], lists["events"], read(dest / "receipts.json"), read(raw))
        store(dest / "production-coverage.json", coverage)
    projected = project(a.day, raw.read_bytes(), read(Path(str(raw) + ".manifest.json")), runs,
                        lists["events"], lists["steps"], read(dest / "receipts.json"), failures,
                        coverage)
    store(dest / "numeric.json", projected)
    final = root / "numeric.json"
    if final.exists():
        require(read(final) == projected, "Two close attempts produced different projections")
    else:
        os.link(dest / "numeric.json", final)


if __name__ == "__main__":
    main()
