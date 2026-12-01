"""Exercise the production wake with synthetic Boat metadata and private temp files."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


WAKE = Path(__file__).with_name("wake.sh")
PIN = "3b9273e6-f19e-4095-92df-1cc362cf9caa"

BOAT = """#!/usr/bin/env python3
import json, os, pathlib, sys
p = pathlib.Path(os.environ["CANDIDATE_FIXTURE"])
args = sys.argv[2:]
cmd = args[0]
with (p / "calls").open("a") as f:
    print(json.dumps(args), file=f)
if cmd == "info":
    net = {"allow": ["us-east-1.pg.psdb.cloud", "junkyardindex.com", "18.208.36.32",
                     "34.204.145.167", "35.153.56.113"], "mode": "allow",
           "inbound": "boat-only", "inboundAllow": [], "status": "enforced", "source": "sandbox"}
    if (p / "bad-network").exists():
        net["inboundAllow"] = ["192.0.2.1"]
    print(json.dumps({"sandbox": {"id": "bx_fixture", "name": "junkyard-index-candidate-dec01",
          "holdsCreatorLogins": False, "monitoring": False, "snapshots": True, "network": net,
          "state": (p / "phase").read_text()}}))
elif cmd == "resume":
    assert "--no-env" in args and "--ttl" in args
    (p / "phase").write_text("idle")
elif cmd == "stop":
    if "--status" in args:
        print('{"stop":{"status":"completed"}}')
    else:
        (p / "phase").write_text("stopped")
        print('{"sandbox":{"id":"bx_fixture"},"operation":{"id":"stop_fixture"}}')
elif cmd == "exec":
    if "systemd-run" in args[-1] and not (p / "finished").exists():
        sys.exit(42)
else:
    sys.exit(1)
"""


class CandidateWake(unittest.TestCase):
    def setUp(self):
        self.files = tempfile.TemporaryDirectory()
        self.addCleanup(self.files.cleanup)
        self.home = Path(self.files.name)
        self.bin = self.home / ".local/bin"
        self.bin.mkdir(parents=True)
        self.control = self.home / ".local/state/junkyard-candidate-observations"
        self.control.mkdir(parents=True, mode=0o700)
        for name, content in (("vm-id", "bx_fixture"), ("worker-version", PIN)):
            file = self.control / name
            file.write_text(content + "\n")
            file.chmod(0o600)
        for name, content in (("boat", BOAT), ("date", "#!/bin/sh\necho 1796087760"),
                              ("sleep", "#!/bin/sh\nexit 0"), ("systemctl", "#!/bin/sh\nexit 0")):
            file = self.bin / name
            file.write_text(content)
            file.chmod(0o700)
        self.phase = self.home / "phase"
        self.phase.write_text("stopped")
        self.wake_script = self.home / "wake.sh"
        self.wake_script.write_text(WAKE.read_text().replace(
            '"$HOME/.local/', '"$CANDIDATE_FIXTURE/.local/'))

    def wake(self):
        return subprocess.run(["bash", str(self.wake_script), "candidate"], capture_output=True,
                              env={**os.environ, "CANDIDATE_FIXTURE": str(self.home),
                                   "PATH": str(self.bin) + os.pathsep + os.environ["PATH"]},
                              timeout=12)

    def calls(self):
        return [json.loads(line) for line in (self.home / "calls").read_text().splitlines()]

    def test_due_uses_only_candidate_roles_and_stops(self):
        result = self.wake()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.phase.read_text(), "stopped")
        calls = self.calls()
        remote = [a[-1] for a in calls if a[0] == "exec"]
        self.assertEqual(len(remote), 2)
        self.assertIn("sync-candidate-witness.ts due /home/user/candidate-observations " + PIN, remote[0])
        self.assertIn("InaccessiblePaths=/home/user/candidate-observation-roles", remote[1])
        self.assertIn("PrivateNetwork=yes", remote[1])
        self.assertIn("judge-candidate-witness.ts", remote[1])
        self.assertEqual(sum(a[0] == "stop" and "--status" not in a for a in calls), 1)
        self.assertFalse(any(self.control.glob("*.verified")))

    def test_unsafe_running_network_stops_before_capture(self):
        self.phase.write_text("idle")
        (self.home / "bad-network").touch()
        self.assertNotEqual(self.wake().returncode, 0)
        self.assertEqual(self.phase.read_text(), "stopped")
        self.assertFalse(any(a[0] == "exec" for a in self.calls()))

    def test_verified_judge_stops_future_wakes(self):
        (self.home / "finished").touch()
        self.assertEqual(self.wake().returncode, 0)
        calls = self.calls()
        self.assertEqual(self.wake().returncode, 0)
        self.assertEqual(self.calls(), calls)


if __name__ == "__main__":
    unittest.main()
