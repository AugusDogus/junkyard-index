"""Exercise the public ownership commands using the expanded legacy schema and synthetic identities."""
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path
from uuid import uuid4

src = Path(__file__).resolve().parents[4] / "packages/oracles/src"
runtime, migration = map(Path, sys.argv[1:])
observed = "2026-01-02T00:00:00.000Z"


def sha(value):
    return hashlib.sha256(value).hexdigest()


def compact(value):
    return json.dumps(value, separators=(",", ":")).encode()


def receipt(source, mode="fenced"):
    accounts = [
        {"externalId": "a", "customerId": "member", "tier": "full"},
        {"externalId": "b", "customerId": None, "tier": "free"},
    ]
    catalog = [{"productId": str(i), "tier": tier} for i, tier in enumerate(("lite", "lite", "full", "full"))]
    subs = [
        {"id": "active", "customerId": "member", "externalId": "a", "productId": "2", "status": "active", "active": True},
        {"id": "old", "customerId": "departed", "externalId": None, "productId": "3", "status": "canceled", "active": False},
    ]
    body = {"version": 1, "environment": "sandbox", "organizationId": "fixture",
            "authIdsSha256": sha(compact(["a", "b"])), "catalog": catalog,
            "accounts": accounts, "subscriptions": subs,
            "unboundCustomers": [{"customerId": "departed", "deletedAt": None}], "outstandingCheckouts": 0}
    envelope = {"mode": mode, "readStartedAt": observed, "readCompletedAt": observed,
                "sourceBackupSha256": sha(source.read_bytes()) if mode == "fenced" else None, "body": body, "sha256": sha(compact(body))}
    return {**envelope, "receiptSha256": sha(compact(envelope))}


def run(name, args, env, accepts=True):
    result = subprocess.run(["bun", src / f"polar-admission-{name}.ts", *args],
                            env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if accepts:
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)
    assert result.returncode != 0, result.stdout


with tempfile.TemporaryDirectory() as private:
    root = Path(private)
    source, output, polar = (root / name for name in ("original.sqlite", "seed.sqlite", "receipt.json"))
    with sqlite3.connect(source) as db:
        db.executescript("""
          CREATE TABLE user(id TEXT PRIMARY KEY);
          CREATE TABLE billing_operation(user_id TEXT PRIMARY KEY REFERENCES user(id),
            state TEXT NOT NULL,token TEXT,expires_at INTEGER NOT NULL);
          INSERT INTO user VALUES ('a'),('b');
          INSERT INTO billing_operation VALUES ('a','checkout_completed',NULL,1),('b','checkout_open',NULL,1);
        """)
        db.executescript(migration.read_text())
    original = sha(source.read_bytes())
    proof = receipt(source)
    polar.write_bytes(compact(proof))
    env = {k: v for k, v in os.environ.items() if not k.startswith(("BILLING_", "POLAR_", "PG_", "TURSO_"))}
    env.update(BILLING_RUNTIME_CLOUD=str(runtime), BILLING_FENCED_POLAR_RECEIPT=str(polar),
               BILLING_POLAR_ENVIRONMENT="sandbox", BILLING_POLAR_ORGANIZATION_ID="fixture",
               BILLING_WRITERS_FENCED_AT=observed, POLAR_LITE_PRODUCT_ID="0", POLAR_LITE_ANNUAL_PRODUCT_ID="1",
               POLAR_FULL_PRODUCT_ID="2", POLAR_FULL_ANNUAL_PRODUCT_ID="3")
    bootstrap = [source, output]
    for wrong in ({"BILLING_POLAR_ENVIRONMENT": "production"}, {"BILLING_POLAR_ORGANIZATION_ID": "wrong"},
                  {"POLAR_FULL_PRODUCT_ID": "wrong"}, {"BILLING_WRITERS_FENCED_AT": "2026-01-03T00:00:00.000Z"}):
        run("bootstrap", bootstrap, env | wrong, False)
        assert not output.exists()
    for bad in (receipt(source, "observation"), {**proof, "sourceBackupSha256": "0" * 64}):
        polar.write_bytes(compact(bad))
        run("bootstrap", bootstrap, env, False)
        assert not output.exists()
    polar.write_bytes(compact(proof))
    wal = Path(str(source) + "-wal")
    wal.write_bytes(b"active")
    run("bootstrap", bootstrap, env, False)
    wal.unlink()
    for mutation in (
        "UPDATE billing_operation SET state='deleting',token='pending' WHERE user_id='a'",
        "UPDATE billing_operation SET expires_at=9999999999999 WHERE state='checkout_open'",
        "INSERT INTO user VALUES ('unexpected')",
        "DROP TABLE polar_admission_effect",
    ):
        altered = root / "altered.sqlite"
        altered.write_bytes(source.read_bytes())
        with sqlite3.connect(altered) as db:
            db.execute(mutation)
        polar.write_bytes(compact(receipt(altered)))
        run("bootstrap", [altered, output], env, False)
        assert not output.exists()
        altered.unlink()
    polar.write_bytes(compact(proof))
    destination_journal = Path(str(output) + "-journal")
    destination_journal.write_bytes(b"orphaned journal")
    run("bootstrap", bootstrap, env, False)
    assert not output.exists() and destination_journal.read_bytes() == b"orphaned journal"
    destination_journal.unlink()
    seed = run("bootstrap", bootstrap, env)
    assert seed["generation"] == proof["receiptSha256"] and seed["sourceBackupSha256"] == original
    assert seed["outputSha256"] != original and output.stat().st_mode & 0o777 == 0o600
    assert sha(source.read_bytes()) == original
    with sqlite3.connect(output) as db:
        assert db.execute("SELECT subscription_id,user_id FROM polar_admission_subscription ORDER BY 1").fetchall() == [("active", "a"), ("old", None)]
        assert db.execute("SELECT * FROM polar_admission_checkout").fetchall() == []
        assert db.execute("SELECT state FROM billing_operation ORDER BY user_id").fetchall() == [("checkout_completed",),("checkout_open",)]
    run("bootstrap", bootstrap, env, False)
    run("bootstrap", [output, root / "another.sqlite"], env, False)
    polar.write_bytes(compact(receipt(output)))
    run("bootstrap", [output, root / "another.sqlite"], env, False)
    assert not (root / "another.sqlite").exists()
    env.update(POLAR_INGRESS_GENERATION=seed["generation"], POLAR_CONTROL_READ_END=seed["readEnd"], POLAR_CONTROL_SQLITE=str(output))
    read = ["sqlite", "read"]
    fence = ["sqlite", "fence"]
    activate = ["sqlite", "activate"]
    first = run("control", read, env)
    assert first["ledgerSha256"] == seed["ledgerSha256"] and first["mode"] == "fenced" and first["grantId"] is None
    run("control", read, env | {"POLAR_INGRESS_GENERATION": "7" * 64}, False)
    grant = str(uuid4())
    claim = env | {"POLAR_CONTROL_PREVIOUS_GRANT": "none", "POLAR_CONTROL_LEDGER_SHA256": first["ledgerSha256"], "POLAR_CONTROL_GRANT": grant}
    run("control", activate, claim | {"POLAR_CONTROL_LEDGER_SHA256": "0" * 64}, False)
    run("control", activate, claim | {"PG_ADMISSION_READ_URL": "postgresql://127.0.0.1:1/missing"}, False)
    live = run("control", activate, claim)
    assert live == run("control", activate, claim) and live["mode"] == "active" and live["grantId"] == grant
    run("control", fence, env | {"POLAR_CONTROL_PREVIOUS_GRANT": str(uuid4())}, False)
    with sqlite3.connect(output) as db:
        db.execute("INSERT INTO polar_admission_delivery VALUES (?,?,?,?,?,?,?,?,?,?)",
                   ("evt", "1" * 64, "{}", "key", "evt", "applied", "legacy", "free", 0, first["readEnd"]))
        db.execute("INSERT INTO polar_admission_effect VALUES (?,?,?,?,?,?)",
                   ("evt","subscription_state_changed","pending",None,None,None))
    closing = env | {"POLAR_CONTROL_PREVIOUS_GRANT": grant}
    run("control", fence, closing, False)
    assert run("control", read, env)["mode"] == "active"
    paused = run("control", ["sqlite", "emergency-fence"], closing)
    assert paused["mode"] == "fenced" and paused["grantId"] == grant and paused["unsettledEffects"] == 1
    run("control", activate, claim, False)
    run("control", activate, claim | {"POLAR_CONTROL_GRANT": str(uuid4()), "POLAR_CONTROL_PREVIOUS_GRANT": grant,
                                      "POLAR_CONTROL_LEDGER_SHA256": paused["ledgerSha256"]}, False)
    assert paused == run("control", read, env)
    assert sha(source.read_bytes()) == original
    print("Bootstrap and ownership controls passed. Two owners, two subscriptions, four products, one unresolved effect retained.")
