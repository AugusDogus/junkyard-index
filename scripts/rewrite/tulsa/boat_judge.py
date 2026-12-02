"""Run only the pinned judge and numeric projection on a transient, network-denied Boat fork."""
import argparse
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import time

PARENT = "bx_7e3n5rzz"


def main():
    p = argparse.ArgumentParser()
    p.add_argument("boat")
    p.add_argument("day")
    p.add_argument("directory", type=Path)
    a = p.parse_args()
    os.umask(0o077)
    out = a.directory
    verdict = out / "verdict.json"
    if verdict.exists():
        return int(bool(json.loads(verdict.read_bytes())["issues"]))
    projection = out / "numeric.json"
    if projection.stat().st_size > 16384:
        raise ValueError("Numeric projection exceeds 16 KiB")
    # The projector constructs a fixed numeric record. Reject nested strings before transfer.
    payload = json.loads(projection.read_bytes())
    fields = {"version", "host", "yard", "unattributed", "cached", "acceptedPages", "vehicles",
              "validatedControls", "validatedBytes", "ownedReports", "nativeSteps"}
    if (set(payload) != fields | {"day", "attempts"} or payload["day"] != a.day or
            any(type(payload[n]) is not int for n in fields) or not isinstance(payload["attempts"], list) or
            any(not isinstance(pair, list) or len(pair) != 2 or any(type(x) is not int for x in pair)
                for pair in payload["attempts"])):
        raise ValueError("Refusing to export anything except the numeric Tulsa projection")
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as stream:
        stream.add(projection, arcname="numeric.json")
        stream.add(Path(__file__).with_name("judge.py"), arcname="judge.py")
    fork = subprocess.check_output([a.boat, "fork", PARENT, "--no-env", "--no-snapshots", "--no-monitoring",
        "--network", "deny", "--ttl", "300", "--json"], timeout=60)
    vm = json.loads(fork)["id"]
    if not re.fullmatch(r"bx_[a-z0-9]+", vm) or vm == PARENT:
        raise ValueError("Unexpected Boat fork identity")
    try:
        for _ in range(45):
            state = json.loads(subprocess.check_output([a.boat, "info", vm, "--json"], timeout=10))["sandbox"]
            if state["state"] in ("running", "idle"):
                break
            time.sleep(2)
        else:
            raise ValueError("Boat fork did not become ready")
        # Use only a validated ISO day as a shell argument.
        from datetime import date
        if date.fromisoformat(a.day).isoformat() != a.day:
            raise ValueError("Invalid date")
        result = subprocess.run([a.boat, "ssh", vm, "set -eu; d=$(mktemp -d); cd \"$d\"; tar xf -; "
            + "status=0; python3 judge.py " + a.day
            + " numeric.json verdict.json || status=$?; cat verdict.json; exit \"$status\""],
            input=archive.getvalue(), stdout=subprocess.PIPE, timeout=100)
        if result.returncode not in (0, 1):
            raise ValueError("Boat judge process failed")
        outcome = json.loads(result.stdout)
        if "day" not in outcome:
            raise ValueError("Boat returned no structured verdict: " + str(outcome)[:300])
        if outcome["day"] != a.day or bool(outcome["issues"]) != bool(result.returncode):
            raise ValueError("Missing Boat verdict or inconsistent exit status")
        with verdict.open("x") as f:
            json.dump(outcome, f)
        return result.returncode
    finally:
        usage = subprocess.run([a.boat, "usage", vm, "--json"], capture_output=True, timeout=20)
        if usage.returncode == 0:
            (out / (vm + "-usage.json")).write_bytes(usage.stdout)
        subprocess.run([a.boat, "delete", "--yes", vm], check=True, timeout=60)


if __name__ == "__main__":
    raise SystemExit(main())
