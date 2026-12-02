"""Expand both checked-in calendars using systemd, without loading any units."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import re
import subprocess
import unittest


UNITS = Path(__file__).parent


def calendar(path):
    dates = set()
    for line in path.read_text().splitlines():
        if line.startswith("OnCalendar="):
            result = subprocess.check_output([
                "systemd-analyze", "calendar", "--base-time=2026-11-30 UTC", "--iterations=100",
                line.removeprefix("OnCalendar="),
            ], text=True, env={"LC_ALL": "C", "TZ": "UTC", "PATH": "/usr/bin:/bin"})
            for stamp in re.findall(r"(?:Next elapse|Iteration #\d+): \w+ (2026-\S+ \S+) UTC", result):
                dates.add(datetime.fromisoformat(stamp).replace(tzinfo=timezone.utc))
    return sorted(dates)


class SearchCalendars(unittest.TestCase):
    def test_initial_wakes_cover_96_distinct_physical_hours_per_role(self):
        for mode, minute in (("buyer", 12), ("candidate", 16)):
            windows = []
            for day, units, prefix in ((1, UNITS, "junkyard-observations"),
                                       (3, UNITS / "dec03", "junkyard-observations-dec03")):
                start = datetime(2026, 12, day, tzinfo=timezone.utc)
                times = calendar(units / f"{prefix}@{mode}.timer")
                expected = [start + timedelta(hours=i+1, minutes=minute) for i in range(48)]
                self.assertEqual(times[:48], expected)
                self.assertLess(times[-1], start + timedelta(days=5))
                windows.extend(t - timedelta(hours=1, minutes=minute) for t in times[:48])
            self.assertEqual(len(set(windows)), 96)

    def test_new_ssr_and_archive_wait_for_final_close(self):
        for suffix, minute, last_day in (("@ssr", 5, 7), ("-archive", 35, 21)):
            times = calendar(UNITS / "dec03" / f"junkyard-observations-dec03{suffix}.timer")
            self.assertEqual(times[0], datetime(2026, 12, 5, 0, minute, tzinfo=timezone.utc))
            self.assertEqual(times[-1].day, last_day)


if __name__ == "__main__":
    unittest.main()
