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
if args[:2] == ["--org", "personal"]:
    args = args[2:]
cmd = args[0]
with (p / "calls").open("a") as f:
    print(json.dumps(args), file=f)
if cmd == "info":
    net = {"allow": ["us-east-1.pg.psdb.cloud", "junkyardindex.com", "18.208.36.32",
                     "34.204.145.167", "35.153.56.113"], "mode": "allow",
           "inbound": "boat-only", "inboundAllow": [], "status": "enforced", "source": "sandbox"}
    if (p / "bad-network").exists():
        net["inboundAllow"] = ["192.0.2.1"]
    name = (p / "vm-name").read_text()
    if "candidate" not in name:
        net["allow"] = ["junkyardindex.com"]
    print(json.dumps({"sandbox": {"id": "bx_fixture", "name": name, "type": "small",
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
                              ("sleep", "#!/bin/sh\nexit 0"), ("systemctl", '#!/bin/sh\necho "$@" >> "$CANDIDATE_FIXTURE/stops"')):
            file = self.bin / name
            file.write_text(content)
            file.chmod(0o700)
        self.phase = self.home / "phase"
        self.phase.write_text("stopped")
        (self.home / "vm-name").write_text("junkyard-index-candidate-dec01")

    def wake(self, mode="candidate", *window):
        return subprocess.run(["bash", str(WAKE), mode, *window], capture_output=True,
                              env={**os.environ, "HOME": str(self.home), "CANDIDATE_FIXTURE": str(self.home),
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

    def test_dec03_ignores_old_final_wake_and_expired_retries(self):
        for now in (1796256720, 1796256960, 1796688000):
            (self.bin / "date").write_text(f"#!/bin/sh\necho {now}")
            for mode in ("buyer", "candidate", "ssr"):
                result = self.wake(mode, "2026-12-03T00:00:00Z")
                self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.home / "calls").exists())
        self.assertFalse((self.control / "wake.lock").exists())
        self.assertNotEqual(self.wake("buyer", "2026-12-02T00:00:00Z").returncode, 0)

    def test_dec03_binds_only_its_vm_and_selects_window_in_both_processes(self):
        window = "2026-12-03T00:00:00Z"
        for mode in ("candidate", "buyer", "ssr"):
            with self.subTest(mode=mode):
                candidate = mode == "candidate"
                name = "candidate" if candidate else "observation"
                folder = self.control.name if candidate else "junkyard-observations"
                control = self.control.parent / (folder + "-dec03")
                control.mkdir(exist_ok=True, mode=0o700)
                for file in self.control.iterdir():
                    target = control / file.name
                    target.write_bytes(file.read_bytes())
                    target.chmod(0o600)
                (self.home / "calls").unlink(missing_ok=True)
                (self.bin / "date").write_text("#!/bin/sh\necho 1796429760")
                # An accidental old ID/name cannot trigger resume, exec or even stop.
                (self.home / "vm-name").write_text("junkyard-index-" + name + "-dec01")
                self.assertNotEqual(self.wake(mode, window).returncode, 0)
                self.assertEqual([a[0] for a in self.calls()], ["info"])
                (self.home / "vm-name").write_text("junkyard-index-" + name + "-dec03")
                (self.home / "finished").touch()
                result = self.wake(mode, window)
                self.assertEqual(result.returncode, 0, result.stderr)
                remote = [a[-1] for a in self.calls() if a[0] == "exec"]
                selected = "/usr/bin/env JYI_SEARCH_WINDOW_START=" + window + " "
                self.assertEqual(len(remote), 2)
                self.assertIn("&& " + selected, remote[0])
                self.assertIn("UMask=0077", remote[1])
                self.assertIn(selected, remote[1].split("UMask=0077")[1])
                self.assertIn("PrivateNetwork=yes", remote[1])
                roles = "candidate-observation-roles" if candidate else "observation-roles"
                self.assertIn("InaccessiblePaths=/home/user/" + roles, remote[1])
                self.assertEqual(self.phase.read_text(), "stopped")
                self.assertEqual((control / f"bx_fixture-1796256000000-{mode}.verified").stat().st_mode & 0o777, 0o600)
                self.assertIn(f"stop junkyard-observations-dec03@{mode}.timer", (self.home / "stops").read_text())
                calls = self.calls()
                self.assertEqual(self.wake(mode, window).returncode, 0)
                self.assertEqual(self.calls(), calls)
                self.assertFalse((self.control / "wake.lock").exists())


if __name__ == "__main__":
    unittest.main()
