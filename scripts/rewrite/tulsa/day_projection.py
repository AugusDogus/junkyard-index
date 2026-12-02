"""Project private Tulsa records into counts and relative socket times for the Boat judge."""
from collections import Counter
from datetime import datetime, timedelta
from hashlib import sha256
import json
import re

DAY = 86_400_000
LATE = 800_000
HOST = "chasencarsauto.com"
BUCKET = "junkyard-index-rewrite-crawlreports-parallel-yklfa3miff2tcgnc"
CHUNK = "step//./src/workflows/vehicle-steps//runDurableSourceChunkStep"
PROJECT = "prj_GDydBUwufnOWA5Jh8s4cGrUjcLhE"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def millis(iso):
    at = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    require(at.utcoffset() == timedelta(), "Expected UTC instant")
    return int(at.timestamp() * 1000)


def window(day):
    start = millis(day + "T00:00:00Z")
    return start, start + DAY + LATE


def workflow_chunks(run, events, steps, deployments=None):
    workflow = run["workflow"]
    require(workflow and 0 < len(events) <= 10000 and 0 < len(steps) <= 10000,
            "Missing or oversized workflow history")
    pin = events[0]["deploymentId"]
    require(isinstance(pin, str) and pin and (deployments is None or pin in deployments)
            and all(isinstance(e["eventId"], str) and e["eventId"] and
                    e["runId"] == workflow and e["deploymentId"] == pin for e in events)
            and len({e["eventId"] for e in events}) == len(events),
            "Workflow deployment or event identity is unverified")
    lifecycle = [e for e in events if e["eventType"].startswith("run_")]
    kinds = Counter(e["eventType"] for e in lifecycle)
    require(kinds["run_created"] == kinds["run_completed"] == 1 and kinds["run_started"] <= 1
            and set(kinds) <= {"run_created", "run_started", "run_completed"},
            "Unclosed or retried workflow")
    step_ids = {s["stepId"] for s in steps}
    require(len(step_ids) == len(steps) and
            all(isinstance(s["stepId"], str) and s["stepId"] and s["runId"] == workflow and s["stepName"]
                and s.get("deploymentId") in (None, pin) for s in steps),
            "Duplicate or foreign workflow step")
    roster = {s["stepId"]: s for s in steps if s["stepName"] == CHUNK}
    # Some event kinds carry only the correlation id. Do not drop retry/failure events.
    require(all(e.get("correlationId") in step_ids for e in events if e["eventType"] == "step_started"),
            "Workflow start has no matching step")
    require(roster and len(roster) <= 6 and all(e["correlationId"] in roster for e in events
            if e.get("stepName") == CHUNK), "Native chunk event absent from step list")
    result = {}
    for sid, step in roster.items():
        history = [e for e in events if e.get("correlationId") == sid]
        explicit = [r["attempt"] for r in [step, *history] if r.get("attempt") is not None]
        require(step["status"] == "completed" and
                all(type(n) is int and n == 1 for n in explicit) and
                all(e.get("stepName") in (None, CHUNK) for e in history) and
                Counter(e["eventType"] for e in history) ==
                {"step_created": 1, "step_started": 1, "step_completed": 1},
                "Incomplete or retried native source chunk")
        times = {e["eventType"]: millis(e["createdAt"]) for e in history}
        require(times["step_created"] <= times["step_started"] <= times["step_completed"],
                "Invalid native chunk chronology")
        result[sid] = times["step_started"], times["step_completed"]
    return result


def promotions(day, coverage):
    start, stop = window(day)
    entries = coverage["active"]
    require(coverage["project"] == PROJECT and coverage["day"] == day and
            coverage["through"] >= stop and 1 <= len(entries) <= 32,
            "Incomplete project promotion coverage")
    previous = None
    ids = set()
    for item in entries:
        at, deployment = item["promotedAt"], item["deploymentId"]
        require((previous is None and at <= start or previous is not None and max(previous, start) < at <= stop)
                and deployment not in ids and re.fullmatch(r"dpl_[A-Za-z0-9]{20,64}", deployment)
                and re.fullmatch(r"[a-f0-9]{40}", item["commit"])
                and re.fullmatch(r"[a-f0-9]{64}", item["controlPlaneSha256"])
                and item["TULSA_CRAWL_TIMING"] == "true" and item["collectorVerified"] is True
                and item["nativeReceiptsVerified"] is True, "Unverified ordinary recorder coverage")
        previous = at
        ids.add(deployment)
    require(coverage["priorProducersDrained"] is True, "Older pinned producers are unresolved")
    return ids


def project(day, raw, manifest, runs, events, steps, receipts, failed, coverage):
    start, stop = window(day)
    dispatch_day = start // DAY
    capture = json.loads(raw)
    reports = capture["reports"]
    require(manifest["bucket"] == BUCKET and manifest["version"] == 1 and
            manifest["prefix"] == "v1/vercel/" and manifest["matchedManifests"] == 2 and
            manifest["readPermission"] == "object-read-only" and
            1 <= manifest["firstListPages"] <= 128 and 1 <= manifest["secondListPages"] <= 128 and
            0 <= manifest["objectBytes"] <= 96 * 1024**2 and
            re.fullmatch(r"[0-9a-f]{64}", manifest["manifestSha256"]) and
            manifest["objects"] == len(reports) <= 40000 and
            manifest["rawSha256"] == sha256(raw).hexdigest() and millis(manifest["capturedAt"]) >= stop
            and capture["stack"] == "vercel"
            and all(millis(v["from"]) == start and millis(v["until"]) == stop for v in (capture, manifest)),
            "R2 coverage or captured bytes differ from the closed ordinary window")
    require(len(runs) == 1, "UTC window needs exactly one overlapping Tulsa publication")
    run = runs[0]
    require(run["source"] == "chasencars" and run["schedule"] == day and
            run["id"] == run["runId"] + ":chasencars" and receipts["runId"] == run["runId"] and
            run["status"] == "success" and run["acceptance"] == "accepted" and
            start <= run["started"] <= run["completed"] <= run["published"] and
            run["completed"] < start + DAY
            and run["vehicles"] >= 220, "Missing or unaccepted ordinary publication")
    chunks = workflow_chunks(run, events, steps, promotions(day, coverage))
    owners = {}
    seen_steps = set()
    for record in receipts["steps"]:
        sid = record["stepId"]
        require(sid in chunks and sid not in seen_steps and record["reports"] and
                not record["failedReportIds"], "Missing, duplicate or failed native step receipt")
        seen_steps.add(sid)
        for batch in record["reports"]:
            require(batch["id"] not in owners, "Duplicate native report ownership")
            owners[batch["id"]] = (sid, batch)
    require(set(chunks) == seen_steps, "Native step receipt coverage differs from workflow")

    counts = Counter()
    attempts = []
    seen = set()
    owned = set()
    for item in reports:
        r = item["report"]
        key = r["source"], r["id"]
        uploaded = millis(item["uploadedAt"])
        require(key not in seen and r["stack"] == "vercel" and start <= uploaded < stop,
                "Duplicate or out-of-window R2 report")
        seen.add(key)
        owner = owners.get(r["id"]) if r["source"] == "chasencars" else None
        if owner:
            sid, batch = owner
            require(batch["rows"] == len(r["rows"]) and batch["dispatches"] ==
                    sum(row["count"] for row in r["rows"] if row["outcome"]["kind"] != "cached"),
                    "R2 body differs from producer's planned dispatch counts")
            owned.add(r["id"])
        for row in r["rows"]:
            if row["utcDay"] != dispatch_day:
                require(not owner, "Owned native step crossed the UTC day")
                continue
            target = row["host"] == HOST
            yard = row.get("yard") == "tulsa"
            source = r["source"] == "chasencars"
            if not (target or yard or source):
                continue
            n = row["count"]
            if row["outcome"]["kind"] == "cached":
                counts["cached"] += n
                continue
            counts["host"] += n if target else 0
            counts["yard"] += n if yard else 0
            if not (target and yard and source and owner):
                counts["unattributed"] += n
                continue
            require(n == 1 and row["transport"] == "http" and
                    row["outcome"] == {"kind": "response", "status": 200, "challenge": False}
                    and row.get("timing") and row["timing"][1] is not None,
                    "Expected individual complete unchallenged HTTP 200")
            sent, done = row["timing"]
            left, right = chunks[owner[0]]
            # R2 LastModified is reported to whole-second resolution by S3.
            require(start <= sent <= done < start + DAY and left <= sent <= done <= right
                    and done < uploaded + 1000 and uploaded <= right,
                    "Socket timing outside its native owner or upload interval")
            attempts.append([sent - start, done - start])
    require(owned == set(owners), "A planned Tulsa report is absent from full-prefix R2")
    require(set(map(tuple, failed)) <= seen, "A logged delivery failure lacks its source/report object")
    return {"version": 1, "day": day, "host": counts["host"], "yard": counts["yard"],
            "unattributed": counts["unattributed"], "cached": counts["cached"],
            "acceptedPages": run["pages"], "vehicles": run["vehicles"], "validatedControls": receipts["requests"],
            "validatedBytes": receipts["bytes"], "ownedReports": len(owned), "nativeSteps": len(chunks),
            "attempts": sorted(attempts)}
