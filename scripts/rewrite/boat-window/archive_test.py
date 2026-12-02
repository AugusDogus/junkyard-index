"""Synthetic transport and retention tests. No Boat account or network access."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("archive", Path(__file__).with_name("archive.py"))
a = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)
VM = "bx_fixture"
PERMIT = f"retire-{VM}-{a.WINDOW}"


class Boat:
    def __init__(self, remote):
        self.folder = remote
        self.phase = "stopped"
        self.creator_logins = False
        self.name = "junkyard-index-observation-dec01"
        self.pending = False
        self.calls = []
        self.drop = False

    def __call__(self, *args, **kwargs):
        action = args[0]
        self.calls.append(action)
        if action == "info":
            waiting = self.phase == "stopped" or self.pending
            self.pending = False
            return {"sandbox": {"id": VM, "name": self.name, "type": "small",
                "holdsCreatorLogins": self.creator_logins, "monitoring": False, "snapshots": True,
                "state": self.phase, "network": {"allow": ["junkyardindex.com"], "mode": "allow",
                "inbound": "boat-only", "status": "pending" if waiting else "enforced",
                "pendingReason": "host" if waiting else None, "source": "sandbox"}}}
        if action == "resume":
            self.pending = True
            assert self.phase == "stopped" and "--no-env" in args and VM in args
            self.phase = "idle"
        elif action == "exec":
            assert self.phase == "idle" and VM in args
            # Run the production fixed reader against the temporary synthetic directory.
            cmd = args[-1].replace("/home/user/observations", str(self.folder))
            run = subprocess.run(["sh", "-c", cmd], capture_output=True, timeout=5)
            return {"exitCode": run.returncode, "success": run.returncode == 0,
                    "stdoutTruncated": False, "stdout": run.stdout.decode()}
        elif action == "stop":
            if "--status" in args:
                return {"stop": {"status": "completed"}}
            self.phase = "stopped"
            return {"sandbox": {"id": VM}, "operation": {"id": "stop_fixture"}}
        elif action in ("delete", "deletion"):
            if action == "delete":
                assert self.phase == "stopped" and VM in args
                self.phase = "deleted"
                if self.drop:
                    raise a.ArchiveError("synthetic lost response")
            return {"operation": {"kind": "sandbox", "targetId": VM, "id": "bdop_fixture",
                                  "status": "pending" if action == "delete" else "completed"}}
        else:
            raise AssertionError(action)


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.remote = root / "remote"
        self.remote.mkdir(mode=0o700)
        self.dest = root / "dest"
        self.dest.mkdir(mode=0o700)
        self.control = os.open(root, a.SAFE_DIR)
        self.fd = os.open(self.dest, a.SAFE_DIR)
        self.addCleanup(os.close, self.control)
        self.addCleanup(os.close, self.fd)
        self.boat = Boat(self.remote)
        for mocked in (patch.object(a, "boat", self.boat), patch.object(a.time, "sleep")):
            mocked.start()
            self.addCleanup(mocked.stop)
        a.keep(self.control, "vm-id", (VM + "\n").encode())

    def source(self, name, value):
        path = self.remote / name
        path.write_bytes(json.dumps(value, separators=(",", ":")).encode())
        path.chmod(0o600)

    def prepare(self):
        for kind in a.KINDS:
            a.keep(self.control, f"{VM}-{a.WINDOW}-{kind}.verified", b"durableHours=48 final=verified\n")
            hashes = []
            for i in range(48):
                name = f"{kind}-{i:02}.json"
                self.source(name, {"version": 1, "windowStart": a.WINDOW, "index": i, "fixture": kind})
                hashes.append(hashlib.sha256((self.remote / name).read_bytes()).hexdigest())
            self.source(kind + "-final.verified", {"version": 1, "windowStart": a.WINDOW,
                "kind": kind, "hourSha256": hashes, "hours": 48, "gateDays": 0})
        self.source("ssr-judge.json", {"receipts": 0, "pairedPages": 0, "capacity": 0,
            "gateDays": 0, "status": "no-paired-SSR-pages-observed"})
        buyer = dict.fromkeys(("completeBatches", "completePages", "completeNonemptyPages",
            "daysWithNonemptyCorroboration", "ambiguousBatches", "unmatchedBatches",
            "truncatedOrInsufficientBatches", "omittedTrustedPages", "unobservedPanelBatches",
            "unscopedArchiveBatches", "collectorRefusals", "incompleteSubmissionsOrPages",
            "recordedBackendEvidenceSufficient", "gatedDays"), 0)
        buyer.update(hours=48, archiveGapHours=[], absentSourceHours=[],
                    candidate={"status": "unknown", "missingCandidateEvidence": 0, "stableReplays": 0})
        self.source("buyer-judge.json", buyer)

    def authorize(self):
        confirmation = (self.dest / "confirmation.json").read_bytes()
        a.keep(self.control, PERMIT, (a.digest(confirmation) + "\n").encode())

    def test_archive_recovery_confirmation_and_retirement(self):
        self.prepare()
        missing = self.remote / "buyer-01.json"
        original = missing.read_bytes()
        missing.unlink()
        with self.assertRaises(a.ArchiveError):
            a.archive(self.control, self.fd)
        self.assertEqual(self.boat.phase, "stopped")
        self.assertTrue((self.dest / "buyer-00.json").is_file())
        self.assertFalse((self.dest / "confirmation.json").exists())
        missing.write_bytes(original)
        missing.chmod(0o600)
        a.archive(self.control, self.fd)
        self.assertEqual(len(list(self.dest.iterdir())), 101)
        self.assertNotIn("status", (self.dest / "ssr-judge.json").read_text())
        self.assertTrue(all(p.stat().st_mode & 0o777 == 0o600 for p in self.dest.iterdir()))
        self.boat.calls.clear()
        with patch.object(a, "evidence", side_effect=AssertionError("rehashed parked archive")):
            a.archive(self.control, self.fd)
        self.assertEqual(self.boat.calls, [])
        self.authorize()
        a.archive(self.control, self.fd)
        self.assertEqual(self.boat.phase, "deleted")
        self.assertEqual(self.boat.calls.count("delete"), 1)
        self.assertIn("deletion", self.boat.calls)
        self.boat.calls.clear()
        a.archive(self.control, self.fd)
        self.assertEqual(self.boat.calls, [])

    def test_delete_ack_loss_never_reissues(self):
        self.prepare()
        a.archive(self.control, self.fd)
        self.authorize()
        self.boat.drop = True
        with self.assertRaises(a.ArchiveError):
            a.archive(self.control, self.fd)
        prior = list(self.boat.calls)
        with self.assertRaisesRegex(a.ArchiveError, "acknowledgement lost"):
            a.archive(self.control, self.fd)
        self.assertEqual(self.boat.calls, prior)
        self.assertEqual(prior.count("delete"), 1)

    def test_absence_policy_and_corruption_preserve_collector(self):
        with patch.object(a.time, "time", return_value=a.EXPIRES + 1), self.assertRaises(a.ArchiveError):
            a.archive(self.control, self.fd)
        self.assertEqual(self.boat.calls, [])
        self.prepare()
        self.boat.creator_logins = True
        with self.assertRaises(a.ArchiveError):
            a.archive(self.control, self.fd)
        self.assertEqual(self.boat.calls, ["info"])
        self.boat.creator_logins = False
        a.archive(self.control, self.fd)
        self.authorize()
        (self.dest / "ssr-47.json").write_bytes(b"altered")
        with self.assertRaises(a.ArchiveError):
            a.archive(self.control, self.fd)
        self.assertNotIn("delete", self.boat.calls)

    def test_remote_chunks_and_disallowed_summary(self):
        self.boat.phase = "idle"
        data = os.urandom(80000)
        p = self.remote / "buyer-00.json"
        p.write_bytes(data)
        p.chmod(0o600)
        self.assertEqual(a.remote_file(VM, p.name, len(data), a.digest(data)), data)
        self.assertGreater(self.boat.calls.count("exec"), 1)
        self.source("ssr-judge.json", {"receipts": 0, "pairedPages": 0, "capacity": 0, "gateDays": 0,
                    "unexpected": "private-fixture"})
        with self.assertRaises(a.ArchiveError):
            a.remote_file(VM, "ssr-judge.json", 8192)
        (self.dest / p.name).symlink_to(p)
        with self.assertRaises(OSError):
            a.keep(self.fd, p.name, data)

    def test_dec03_rejects_old_markers_identity_and_manifest(self):
        self.prepare()  # Only Dec1 stream markers and manifests exist.
        with patch.object(a, "WINDOW", a.DEC03), patch.object(a, "EXPIRES", 1796688000), \
             patch.object(a.time, "time", return_value=1796431000):
            a.archive(self.control, self.fd)
            self.assertEqual(self.boat.calls, [])
            for kind in a.KINDS:
                a.keep(self.control, f"{VM}-{a.WINDOW}-{kind}.verified", b"durableHours=48 final=verified\n")
            with self.assertRaisesRegex(a.ArchiveError, "identity"):
                a.archive(self.control, self.fd)
            self.assertEqual(self.boat.calls, ["info"])
            self.boat.name = "junkyard-index-observation-dec03"
            with self.assertRaisesRegex(a.ArchiveError, "evidence command"):
                a.archive(self.control, self.fd)
            self.assertEqual(self.boat.phase, "stopped")
            self.assertFalse(list(self.dest.iterdir()))
            self.prepare()
            a.archive(self.control, self.fd)
            receipt = json.loads((self.dest / "confirmation.json").read_bytes())
            self.assertEqual((receipt["windowStart"], receipt["hours"]), (a.DEC03, 96))
            self.authorize()  # Old window's filename, even with the new receipt digest.
            self.boat.calls.clear()
            a.archive(self.control, self.fd)
            self.assertEqual(self.boat.calls, [])

    def test_dec03_archive_outside_retention_schedule_never_reads_binding(self):
        with patch.object(a, "WINDOW", a.DEC03):
            for now in (1796428800, a.ARCHIVE_END):
                with patch.object(a.time, "time", return_value=now):
                    a.archive(-1, -1)
        self.assertEqual(self.boat.calls, [])


if __name__ == "__main__":
    unittest.main()
