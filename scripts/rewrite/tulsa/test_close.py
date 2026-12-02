import copy
import hashlib
import json
import unittest
from datetime import datetime, timezone
from day_projection import BUCKET, CHUNK, HOST, PROJECT, project, window
from judge import judge

DATE = "2026-12-03"
START, END = window(DATE)
DEPLOY = "dpl_" + "A" * 24


def utc(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()


def fixture():
    run = {"source": "chasencars", "schedule": DATE, "id": "run:chasencars", "runId": "run",
           "workflow": "workflow", "status": "success", "acceptance": "accepted", "pages": 6,
           "started": START + 5000, "completed": START + 30000, "published": START + 40000,
           "vehicles": 400}
    roster = []
    events = []
    delivery = []
    reports = []

    def event(sid, kind, ms):
        events.append({"eventId": str(len(events)), "runId": "workflow", "eventType": kind,
                       "stepName": CHUNK if sid else None, "correlationId": sid,
                       "deploymentId": DEPLOY, "createdAt": utc(START + ms)})

    event(None, "run_created", 1)
    event(None, "run_started", 2)
    for i in range(3):
        sid, rid = str(i), "report-" + str(i)
        ms = 10000 + i * 4000
        event(sid, "step_created", ms - 5)
        event(sid, "step_started", ms)
        event(sid, "step_completed", ms + 3100)
        roster.append({"runId": "workflow", "stepId": sid, "stepName": CHUNK, "status": "completed", "attempt": 1})
        delivery.append({"stepId": sid, "reports": [{"id": rid, "rows": 2, "dispatches": 2}], "failedReportIds": []})
        rows = [{"utcDay": START // 86400000, "host": HOST, "yard": "tulsa", "count": 1,
                 "transport": "http", "outcome": {"kind": "response", "status": 200, "challenge": False},
                 "timing": [START + ms + j, START + ms + j + 400]} for j in (0, 2000)]
        reports.append({"uploadedAt": utc(START + ms + 3000),
                        "report": {"source": "chasencars", "stack": "vercel", "id": rid, "rows": rows}})
    event(None, "run_completed", 31000)
    cap = {"stack": "vercel", "from": utc(START), "until": utc(END), "reports": reports}
    manifest = {"bucket": BUCKET, "version": 1, "prefix": "v1/vercel/", "matchedManifests": 2,
                "readPermission": "object-read-only", "firstListPages": 25, "secondListPages": 25,
                "objectBytes": 1024, "manifestSha256": "0" * 64, "capturedAt": utc(END + 3000),
                "from": utc(START), "until": utc(END)}
    coverage = {"project": PROJECT, "day": DATE, "through": END, "priorProducersDrained": True,
                "active": [{"promotedAt": START - 5000, "deploymentId": DEPLOY, "commit": "a"*40,
                            "controlPlaneSha256": "1"*64, "TULSA_CRAWL_TIMING": "true",
                            "collectorVerified": True, "nativeReceiptsVerified": True}]}
    return dict(cap=cap, manifest=manifest, runs=[run], steps=roster, events=events, failed=[],
                receipts={"runId": "run", "requests": 6, "bytes": 9000, "steps": delivery}, coverage=coverage)


def close(f):
    raw = json.dumps(f["cap"]).encode()
    m = dict(objects=len(f["cap"]["reports"]), rawSha256=hashlib.sha256(raw).hexdigest(), **f["manifest"])
    return project(DATE, raw, m, f["runs"], f["events"], f["steps"], f["receipts"], f["failed"], f["coverage"])


class CloseTests(unittest.TestCase):
    def test_single_owned_traverse(self):
        p = close(fixture())
        self.assertEqual(judge(p, DATE)["limits"], {"ordinaryReserve": 6, "hostCeiling": 6,
                         "yardCeiling": 6, "separateCrawlerHeadroom": 0, "completionGapMs": 1600})
        self.assertNotIn("runId", json.dumps(p))

    def test_unknown_contributor_charged_by_dispatch_day(self):
        f = fixture()
        extra = copy.deepcopy(f["cap"]["reports"][0])
        extra["report"].update(source="other", id="extra")
        extra["uploadedAt"] = utc(END - 1000)
        for row in extra["report"]["rows"]:
            row.pop("timing")
        extra["report"]["rows"][1]["utcDay"] += 1
        f["cap"]["reports"].append(extra)
        p = close(f)
        self.assertEqual((p["host"], p["unattributed"]), (7, 1))
        self.assertIsNone(judge(p, DATE)["limits"])

    def test_independent_owner_and_integrity_gates(self):
        for field in ("late", "retry", "owner", "challenge", "terminal", "missing", "foreign",
                      "plan", "deployment", "flag", "failure", "duplicate", "phase"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                f = fixture()
                reports = f["cap"]["reports"]
                row = reports[0]["report"]["rows"][0]
                receipts = f["receipts"]["steps"]
                if field == "late": f["manifest"]["until"] = utc(END - 1000)
                if field == "retry": f["steps"][0]["attempt"] = 2
                if field == "owner": receipts[0]["reports"], receipts[1]["reports"] = receipts[1]["reports"], receipts[0]["reports"]
                if field == "challenge": row["outcome"]["challenge"] = True
                if field == "terminal": row["timing"][1] = None
                if field == "missing": reports.pop()
                if field == "foreign": f["events"][1]["runId"] = "another"
                if field == "plan": receipts[0]["reports"][0]["dispatches"] = 1
                if field == "deployment": f["coverage"]["active"][0]["promotedAt"] = START + 1
                if field == "flag": f["coverage"]["active"][0]["TULSA_CRAWL_TIMING"] = "false"
                if field == "failure": f["failed"] = [("unknown", "missing")]
                if field == "duplicate": f["runs"].append(f["runs"][0])
                if field == "phase": f["runs"][0]["acceptance"] = "pending"
                close(f)

    def test_events_establish_attempts_across_the_cli_page_boundary(self):
        f = fixture()
        del f["steps"][0]["attempt"]
        f["steps"][1]["attempt"] = None
        # The operator retains the one array emitted by inspect --all --limit 100.
        extras = [dict(f["events"][0], eventId="other-" + str(i), eventType="wait_completed")
                  for i in range(101)]
        f["events"][5:5] = extras
        self.assertEqual(len(close(f)["attempts"]), 6)
        started = next(e for e in f["events"] if e["eventType"] == "step_started")
        for mutation in ("missing", "repeated", "duplicate-id", "deployment", "step-deployment",
                         "foreign-name", "null-id", "ambiguous-correlation", "explicit", "event-attempt"):
            with self.subTest(mutation=mutation):
                g = copy.deepcopy(f)
                event = next(e for e in g["events"] if e["eventId"] == started["eventId"])
                if mutation == "missing": g["events"].remove(event)
                if mutation == "repeated": g["events"].append(dict(event, eventId="retry"))
                if mutation == "duplicate-id": g["events"].append(dict(event))
                if mutation == "deployment": event["deploymentId"] = "other"
                if mutation == "step-deployment": g["steps"][0]["deploymentId"] = "other"
                if mutation == "foreign-name": event["stepName"] = "another step"
                if mutation == "null-id": event["eventId"] = None
                if mutation == "ambiguous-correlation": event["correlationId"] = None
                if mutation == "explicit": g["steps"][0]["attempt"] = True
                if mutation == "event-attempt": event["attempt"] = 2
                with self.assertRaises(ValueError):
                    close(g)

    def test_judge_boundaries(self):
        p = close(fixture())
        p["attempts"][1][0] -= 1
        self.assertIsNone(judge(p, DATE)["limits"])
        p = close(fixture())
        p["attempts"][-1][1] = p["attempts"][0][0] + 180000
        self.assertIsNone(judge(p, DATE)["limits"])


if __name__ == "__main__":
    unittest.main()
