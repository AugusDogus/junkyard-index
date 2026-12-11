"""Make a local Polar fence fixture from the same private rehearsal image."""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, separators=(",", ":")).encode()).hexdigest()


image, mode, observed = sys.argv[1:]
with sqlite3.connect(f"file:{image}?mode=ro", uri=True) as db:
    owners = [row[0] for row in db.execute("SELECT id FROM user ORDER BY id COLLATE BINARY")]
products = [{"productId": str(i), "tier": tier} for i, tier in enumerate(("lite", "lite", "full", "full"))]
body = {
    "version": 1,
    "environment": "sandbox",
    "organizationId": "fixture",
    "authIdsSha256": fingerprint(owners),
    "catalog": products,
    "accounts": [{"externalId": user, "customerId": None, "tier": "free"} for user in owners],
    "subscriptions": [],
    "unboundCustomers": [],
    "outstandingCheckouts": 0,
}
envelope = {
    "mode": mode,
    "readStartedAt": observed,
    "readCompletedAt": observed,
    "sourceBackupSha256": hashlib.sha256(Path(image).read_bytes()).hexdigest() if mode == "fenced" else None,
    "body": body,
    "sha256": fingerprint(body),
}
print(json.dumps({**envelope, "receiptSha256": fingerprint(envelope)}))
