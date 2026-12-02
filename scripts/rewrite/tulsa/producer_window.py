"""Trusted operator witnesses the alias, recorder configuration and native producer drain."""
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from day_projection import PROJECT, millis, require, window
from rolling_logs import TEAM

NAMES = {"BLOB_READ_WRITE_TOKEN", "CRAWL_EVIDENCE_URL", "CRAWL_EVIDENCE_KEY", "TULSA_CRAWL_TIMING"}
DOMAIN = "junkyardindex.com"
def read(path):
    return json.loads(path.read_bytes())


def store(path, obj):
    with path.open("x") as out:
        json.dump(obj, out, allow_nan=False, separators=(",", ":"))


def now():
    return int(datetime.now(timezone.utc).timestamp() * 1000)


def control(vercel):
    def api(path):
        data = subprocess.check_output([vercel, "api", path + "?teamId=" + TEAM, "--scope", "augies-projects", "--raw"],
                                       timeout=35)
        require(len(data) <= 4 * 1024**2, "Oversized production control-plane response")
        return json.loads(data)
    alias = api("/v4/aliases/" + DOMAIN)
    project = api("/v9/projects/" + PROJECT)
    owner = alias["deploymentId"]
    require(re.fullmatch(r"dpl_[A-Za-z0-9]{20,64}", owner) and project["id"] == alias["projectId"] == PROJECT
            and alias["alias"] == DOMAIN and not alias["deletedAt"] and not alias["redirect"]
            and project["crons"]["deploymentId"] == project["targets"]["production"]["id"] == owner
            and project["crons"]["disabledAt"] is None, "Production alias, target and enabled cron owner disagree")
    dep = api("/v13/deployments/" + owner)
    names = {v.split("=", 1)[0] if isinstance(v, str) else v["key"] for v in dep["env"]}
    sha = dep["meta"].get("githubCommitSha") or dep["meta"].get("observationReleaseSha")
    require(dep["projectId"] == PROJECT and dep["id"] == owner and dep["target"] == "production"
            and dep["readyState"] == "READY" and DOMAIN in dep["alias"] and NAMES <= names
            and re.fullmatch("[0-9a-f]{40}", sha or ""), "Missing immutable production recorder or alias metadata")
    bindings = [e for e in api("/v10/projects/" + PROJECT + "/env")["envs"]
                if e["key"] in NAMES and "production" in e["target"]]
    require(len(bindings) == len(NAMES) and {b["key"] for b in bindings} == NAMES
            and all(b["updatedAt"] <= dep["createdAt"] for b in bindings),
            "Recorder bindings changed after the deployment build")
    child = subprocess.run([vercel, "env", "run", "-e", "production", "--", "/usr/bin/python3", "-I", "-c",
        "import os,sys; sys.exit(0 if os.environ.get('TULSA_CRAWL_TIMING')=='true' else 1)"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=45)
    require(child.returncode == 0, "Production Tulsa timing value could not be verified")
    return {"alias": alias["uid"], "aliasCreated": alias["createdAt"], "aliasUpdated": alias["updatedAt"],
            "deploymentId": owner, "promotedAt": dep["aliasAssignedAt"], "commit": sha,
            "bindings": {b["key"]: [b["id"], b["updatedAt"]] for b in bindings}}


def roster(node, modules, folder, operation, *bounds):
    subprocess.run([node, Path(__file__).with_name("workflow_roster.mjs"), modules, folder, operation,
                    *map(str, bounds)], check=True, timeout=480)


def rows(folder, key):
    result, seen, cursor = {}, set(), None
    for i in range(100):
        page = read(folder / f"{key}-{i}.json")
        require(page["cursor"] == cursor and len(page["data"]) <= 100, "Broken workflow page chain")
        for row in page["data"]:
            require(row["runId"] not in result, "Duplicate workflow in the native page chain")
            result[row["runId"]] = row
        cursor = page["next"]
        if not page["hasMore"]:
            return result
        require(cursor and cursor not in seen and page["data"], "Truncated workflow roster")
        seen.add(cursor)
    raise ValueError("Native workflow roster exceeded its boundary")


def source_producer(row):
    # These are the native pass and worker that can schedule and execute a durable source chunk.
    return row["workflowName"] in {"workflow//./src/workflows/vehicle-ingestion//vehicleIngestionPassWorkflow",
                                   "workflow//./src/workflows/vehicle-ingestion//vehicleIngestionWorkflow"}


def opening(day, root, vercel, node, modules):
    start, _ = window(day)
    target = root / "opening"
    if target.exists():
        return
    begun = now()
    require(start - 30 * 60000 <= begun < start, "Opening witness must run before the dispatch day")
    tmp = Path(tempfile.mkdtemp(prefix=".opening-", dir=root))
    owner = control(vercel)
    roster(node, modules, tmp, "open")
    same_owner = owner == control(vercel)
    end = now()
    require(end < start and same_owner, "Production changed during the opening observation")
    store(tmp / "manifest.json", {"day": day, "started": begun, "completed": end, "owner": owner})
    tmp.rename(target)


def closed_coverage(day, root, dest, vercel, node, modules, events, receipts, capture):
    start, stop = window(day)
    before = read(root / "opening/manifest.json")
    require(before["day"] == day and start - 30 * 60000 <= before["started"] <= before["completed"] < start
            and now() >= stop, "Missing dated opening or closed delivery horizon")
    after = control(vercel)
    store(dest / "control.json", after)
    require(after == before["owner"] and max(after["promotedAt"], after["aliasUpdated"]) <= before["started"],
            "Production assignment or build changed during coverage. Reconcile the promotion history.")
    owner = after["deploymentId"]
    roster(node, modules, dest, "active", before["started"], stop)
    active = rows(dest, "active")
    require(events and any(r["runId"] == events[0]["runId"] and r["deploymentId"] == owner for r in active.values()),
            "Ordinary native run missing from project-wide activity")
    opened = {}
    for location in [root / "opening", *sorted(root.glob("open-workflows-*"))]:
        for status in ("pending", "running"):
            opened.update(rows(location, status))
    foreign = {r["runId"]: r for r in [*opened.values(), *active.values()]
               if source_producer(r) and r["deploymentId"] != owner}
    store(dest / "lookup.json", sorted(foreign))
    roster(node, modules, dest, "terminal")
    for rid, row in foreign.items():
        evidence = read(dest / (rid + ".json"))
        r = evidence["run"]
        final = {"completed": "run_completed", "failed": "run_failed", "cancelled": "run_cancelled"}.get(r["status"])
        require(final and r["runId"] == rid and r["deploymentId"] == row["deploymentId"]
                and millis(r["completedAt"]) < start and any(e["runId"] == rid and e["eventType"] == final
                    and millis(e["createdAt"]) < start for e in evidence["events"]),
                "An older native producer lacks a terminal event before the dispatch day")
    known = {b["id"] for step in receipts["steps"] for b in step["reports"]}
    accepted = {r["report"]["id"] for r in capture["reports"] if r["report"]["source"] == "chasencars"
                and any(row.get("timing") and row.get("yard") == "tulsa" for row in r["report"]["rows"])}
    require(events and all(e["deploymentId"] == owner for e in events) and known and known <= accepted,
            "Timing and native receipt ownership were not witnessed on the pinned receiver")
    evidence_hash = sha256()
    paths = [*dest.glob("*.json"), *(root / "opening").glob("*.json"),
             *root.glob("open-workflows-*/*.json")]
    for path in sorted(paths):
        evidence_hash.update(str(path.relative_to(root)).encode() + b"\0" + sha256(path.read_bytes()).digest())
    return {"project": PROJECT, "day": day, "through": stop, "priorProducersDrained": True,
            "active": [{"promotedAt": after["promotedAt"], "deploymentId": owner, "commit": after["commit"],
                        "controlPlaneSha256": evidence_hash.hexdigest(), "TULSA_CRAWL_TIMING": "true",
                        "nativeReceiptsVerified": True, "collectorVerified": True}]}


if __name__ == "__main__":
    import sys
    os.umask(0o077)
    day, root, vercel, node, modules = sys.argv[1:]
    opening(day, Path(root), vercel, node, modules)
