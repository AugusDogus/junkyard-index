import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import producer_window as pw
from test_close import DATE, START, END, DEPLOY, utc


class ProductionWindowTests(unittest.TestCase):
    def test_only_terminal_older_producers_can_clear_the_boundary(self):
        with tempfile.TemporaryDirectory() as workspace:
            root = Path(workspace)
            opening = root / "opening"
            opening.mkdir()
            owner = dict(deploymentId=DEPLOY, commit="a"*40, promotedAt=START-900000, aliasUpdated=START-900000)
            pw.store(opening / "manifest.json", dict(day=DATE, started=START-10000, completed=START-9000, owner=owner))
            old = dict(runId="wrun_old", deploymentId="dpl_old", workflowName="workflow//./src/workflows/vehicle-ingestion//vehicleIngestionWorkflow")
            current = dict(old, runId="wrun_current", deploymentId=DEPLOY)
            def page(items):
                return dict(data=items, cursor=None, next=None, hasMore=False)
            pw.store(opening / "pending-0.json", page([]))
            pw.store(opening / "running-0.json", page([old]))
            timestamps = [START-2000, START, START-1000]
            def roster(_, __, folder, operation, *bounds):
                if operation == "active":
                    self.assertEqual(bounds, (START-10000, END))
                    pw.store(folder / "active-0.json", page([current]))
                else:
                    self.assertEqual(json.loads((folder/"lookup.json").read_bytes()), ["wrun_old"])
                    stamp=utc(timestamps.pop(0))
                    pw.store(folder / "wrun_old.json", dict(run=dict(old,status="completed",completedAt=stamp),
                            events=[dict(runId="wrun_old", eventType="run_completed", createdAt=stamp)]))
            args = ([dict(runId=current["runId"],deploymentId=DEPLOY)],dict(steps=[dict(reports=[dict(id="r")])]),
                    dict(reports=[dict(report=dict(source="chasencars",id="r",rows=[dict(yard="tulsa",timing=[1,2])]))]))
            def run(n):
                dest=root / str(n)
                dest.mkdir()
                return pw.closed_coverage(DATE,root,dest,"vercel","node","modules",*args)
            with patch.object(pw,"now",return_value=END+10), patch.object(pw,"control",return_value=owner), patch.object(pw,"roster",roster):
                self.assertTrue(run(1)["priorProducersDrained"])
                with self.assertRaisesRegex(ValueError,"terminal event"):
                    run(2)
                args[2]["reports"].clear()
                with self.assertRaisesRegex(ValueError,"receiver"):
                    run(3)
                with patch.object(pw,"control",return_value=dict(owner,aliasUpdated=END)):
                    with self.assertRaisesRegex(ValueError,"assignment"):
                        run(4)
