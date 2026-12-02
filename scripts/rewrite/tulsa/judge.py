"""Offline Boat verdict over the operator's bounded numeric projection."""
import argparse
from datetime import date
import json
from pathlib import Path

FIELDS = {"version", "day", "host", "yard", "unattributed", "cached", "acceptedPages", "vehicles",
          "validatedControls", "validatedBytes", "ownedReports", "nativeSteps", "attempts"}


def judge(p, day):
    issues = []
    if set(p) != FIELDS or p["day"] != day or date.fromisoformat(day).isoformat() != day:
        raise ValueError("Projection identity or fields differ from the expected date and contract")
    if any(type(p[k]) is not int or p[k] < 0 for k in FIELDS - {"attempts", "day"}):
        raise ValueError("Invalid numeric projection")
    attempts = p["attempts"]
    if not isinstance(attempts, list) or len(attempts) > 256 or any(
            not isinstance(pair, list) or len(pair) != 2 or
            any(type(n) is not int for n in pair) or not 0 <= pair[0] <= pair[1] < 86400000
            for pair in attempts):
        raise ValueError("Invalid socket timing")
    if p["version"] != 1 or not all(p[k] == 6 for k in ("host", "yard", "acceptedPages", "validatedControls")):
        issues.append("source-host-yard-count")
    if p["unattributed"] or p["cached"] or p["vehicles"] < 220 or not (
            1 <= p["nativeSteps"] <= p["ownedReports"] <= 6 and 6 <= p["validatedBytes"] <= 12 * 1024**2):
        issues.append("native-source-coverage")
    minimum = min((b[0] - a[1] for a, b in zip(attempts, attempts[1:])), default=None)
    elapsed = attempts[-1][1] - attempts[0][0] if attempts else None
    if len(attempts) != 6 or minimum is None or minimum < 1600:
        issues.append("physical-attempts-or-pacing")
    if elapsed is None or elapsed >= 180000:
        issues.append("native-deadline")
    limits = None if issues else {"hostCeiling": 6, "yardCeiling": 6, "ordinaryReserve": 6,
                                 "separateCrawlerHeadroom": 0, "completionGapMs": minimum}
    return {"day": day, "kind": "ordinary-baseline", "minimumGapMs": minimum,
            "elapsedMs": elapsed, "limits": limits, "issues": issues}


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("day")
    p.add_argument("projection", type=Path)
    p.add_argument("output", type=Path)
    a = p.parse_args()
    result = judge(json.loads(a.projection.read_bytes()), a.day)
    with a.output.open("x") as f:
        json.dump(result, f)
    raise SystemExit(int(bool(result["issues"])))
