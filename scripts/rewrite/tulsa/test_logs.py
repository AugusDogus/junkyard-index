from pathlib import Path
import hashlib
import json
import tempfile
import unittest
from day_projection import PROJECT
from rolling_logs import closed_log_failures, intervals, iso, request, verify_segment


def segment(root, span, more=False):
    start, stop = span
    folder = root / str(start)
    folder.mkdir()
    text = "Crawl evidence delivery failed for chasencars, report 00000000-0000-4000-8000-000000000001 (HTTP 401)."
    event = {"timestamp": iso(start), "projectId": PROJECT, "environment": "production", "truncated": False, "message": text}
    body = {"request": request(start, stop, None), "response": {"events": [event], "pagination": {"hasMore": more, "nextCursor": "next" if more else None}}}
    raw = json.dumps(body).encode()
    (folder / "page-0.json").write_bytes(raw)
    meta = {"version": 1, "project": PROJECT, "start": start, "stop": stop, "completed": stop + 60000,
            "pages": [hashlib.sha256(raw).hexdigest()]}
    (folder / "manifest.json").write_text(json.dumps(meta))
    return folder


class RollingTests(unittest.TestCase):
    def test_exact_union_and_duplicate_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for span in intervals("2026-12-03"):
                segment(root, span)
            self.assertEqual(closed_log_failures(root, "2026-12-03"), [("chasencars", "00000000-0000-4000-8000-000000000001")])
            first = root / str(intervals("2026-12-03")[0][0])
            (first / "page-0.json").write_text("{}")
            with self.assertRaises(ValueError):
                closed_log_failures(root, "2026-12-03")

    def test_missing_or_truncated_slice(self):
        with tempfile.TemporaryDirectory() as tmp:
            span = intervals("2026-12-03")[0]
            root = Path(tmp)
            with self.assertRaises(FileNotFoundError):
                closed_log_failures(root, "2026-12-03")
            folder = segment(root, span, True)
            with self.assertRaises(ValueError):
                verify_segment(folder, *span)
