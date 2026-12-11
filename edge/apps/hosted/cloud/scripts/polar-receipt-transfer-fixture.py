"""Private, synthetic SQLite source and independent Polar reconciliation and readback judges."""
import hashlib
import json
import sqlite3
import sys
from pathlib import Path

GRANT = "732e020a-5e66-4fb7-a080-315000000001"
HISTORY_TIME = "2024-01-01T00:00:00.100001Z"
CANDIDATE_TIME = "2024-01-01T00:00:03.123456Z"
PRODUCTS = [(str(i), tier) for i, tier in enumerate(("lite", "lite", "full", "full", "full"))]
TABLES = ("generation", "product", "customer", "subscription", "checkout", "delivery", "effect")


def compact(value):
    return json.dumps(value, separators=(",", ":"))


def sha(value):
    return hashlib.sha256(value.encode()).hexdigest()


def fingerprint(value):
    return sha(compact(value))


def legacy_source(oracle, legacy):
    with sqlite3.connect("source.sqlite") as db:
        db.execute("PRAGMA foreign_keys=ON")
        for domain in ("auth", "alert", "billing"):
            db.executescript((oracle / (domain + "-transfer") / "fixtures/legacy.sql").read_text())
        for suffix in ("polar_admission", "polar_signup_roster"):
            [migration] = (legacy / "drizzle").glob(f"*_{suffix}.sql")
            db.executescript(migration.read_text())
        db.executescript("""
          INSERT INTO user(id,name,email,created_at,updated_at) VALUES
            ('member','Member','member@example.invalid',1000,2000),
            ('guest','Guest','guest@example.invalid',1000,2000);
          INSERT INTO billing_operation VALUES ('member','checkout_completed',NULL,3000);
          INSERT INTO polar_admission_checkout VALUES ('member','old-checkout');
          INSERT INTO saved_search(id,user_id,name,query,filters,created_at,updated_at)
            VALUES ('guest-search','guest','Guest','ford','{}',1000,2000);
          INSERT INTO account(id,account_id,provider_id,user_id,access_token,created_at,updated_at)
            VALUES ('member-link','fixture','discord','member','synthetic-old',1000,2000);
          INSERT INTO session(id,expires_at,token,created_at,updated_at,user_id)
            VALUES ('revoked',4000,'synthetic-old',1000,2000,'member'),
                   ('guest-session',4000,'synthetic-guest',1000,2000,'guest');
          INSERT INTO sqlite_sequence(name,seq) VALUES ('vehicle_change_v2',23);
        """)
        db.execute("INSERT INTO polar_admission_generation VALUES (1,?,'production','fixture',?,'fenced',?)",
                   ("a" * 64, "2024-01-01T00:00:01.000000Z", GRANT))
        db.executemany("INSERT INTO polar_admission_product VALUES (?,?)", PRODUCTS)
        db.execute("INSERT INTO polar_admission_customer VALUES ('member','customer','full',?,?)",
                   (HISTORY_TIME, '["2"]'))
        db.execute("INSERT INTO polar_admission_customer VALUES ('guest',NULL,'free',NULL,NULL)")
        db.execute("INSERT INTO polar_admission_subscription VALUES ('prior','member','customer','2','old-checkout')")
        event = {"type": "customer.state_changed", "deliveryId": "legacy", "digest": "b" * 64,
                 "occurredAt": HISTORY_TIME, "organizationId": "fixture", "customerId": "customer",
                 "externalId": "member", "productIds": ["2"]}
        db.execute("INSERT INTO polar_admission_delivery VALUES (?,?,?,?,?,'applied','legacy','full',1,?)",
                   ("legacy", event["digest"], json.dumps(event), compact([event["type"], "customer", HISTORY_TIME]),
                    "legacy", "2024-01-01T00:00:00.500001Z"))
        evidence = compact(["polar-effect/v1", ["subscription_state_changed",
                            fingerprint([event["type"], "customer", HISTORY_TIME]),
                            "768ba9af-9951-4220-a112-72cd44c4043b"], "confirmed",
                            [200, "fixture-receipt-id", "application/json", sha('{"status":"Ok"}')]])
        db.execute("""INSERT INTO polar_admission_effect VALUES
                    ('legacy','subscription_state_changed','confirmed',NULL,?,?)""", (sha(evidence), evidence))


def receipt(image, phase, observed):
    with sqlite3.connect(f"file:{image}?mode=ro", uri=True) as db:
        ids = [r[0] for r in db.execute("SELECT id FROM user ORDER BY id COLLATE BINARY")]
    subscriptions = [{"id": "prior", "customerId": "customer", "externalId": "member",
                      "productId": "2", "status": "active", "active": True}]
    if phase in ("rollback", "inactive-new"):
        subscriptions.insert(0, {**subscriptions[0], "id": "new", "productId": "3"})
        if phase == "inactive-new":
            subscriptions[0].update(status="canceled", active=False)
    body = {
        "version": 1, "environment": "production", "organizationId": "fixture", "authIdsSha256": fingerprint(ids),
        "catalog": [{"productId": name, "tier": tier} for name, tier in PRODUCTS],
        "accounts": [{"externalId": owner, "customerId": "customer" if owner == "member" else None,
                      "tier": "full" if owner == "member" else "free"} for owner in ids],
        "subscriptions": subscriptions, "unboundCustomers": [], "outstandingCheckouts": 0,
    }
    envelope = {"mode": "fenced", "readStartedAt": observed, "readCompletedAt": observed,
                "sourceBackupSha256": hashlib.sha256(image.read_bytes()).hexdigest(),
                "body": body, "sha256": fingerprint(body)}
    print(compact({**envelope, "receiptSha256": fingerprint(envelope)}))


def snapshot(db):
    db.row_factory = sqlite3.Row
    tables = []
    for name in TABLES:
        relation = "polar_admission_" + name
        records = []
        for row in db.execute(f'SELECT * FROM "{relation}"'):
            pk = compact([row["delivery_id"], row["kind"]]) if name == "effect" else str(row[0])
            records.append({"relation": relation, "row_key": pk, "row_image": dict(row)})
        records.sort(key=lambda row: row["row_key"].encode())
        tables.append({"relation": relation, "count": len(records), "sha256": fingerprint(records)})
    return {"digest": fingerprint(tables), "tables": tables}


def judge():
    load = lambda p: json.loads(Path(p).read_text())
    first, retry, release, fence = map(load, ("first.json", "retry.json", "release.json", "fence.json"))
    with sqlite3.connect("file:source.sqlite?mode=ro", uri=True) as source:
        assert snapshot(source) == load("captured.json") == load("imported.json")
        old = tuple(source.execute("SELECT * FROM polar_admission_delivery").fetchone())
        old_effect = tuple(source.execute("SELECT * FROM polar_admission_effect").fetchone())
    with sqlite3.connect("file:recovery.sqlite?mode=ro", uri=True) as db:
        proof = snapshot(db)
        assert [r["count"] for r in proof["tables"]] == [1, 5, 1, 2, 0, 5, 5]
        assert first["admission"]["digest"] == retry["admission"]["digest"] == proof["digest"]
        assert db.execute("SELECT digest FROM jyi_polar_replay").fetchone()[0] == proof["digest"]
        assert release == {"writer_revision": 3, "environment": "production", "organization_id": "fixture",
                           "legacy_generation": fence["receiptSha256"], "read_end": "2024-01-01T00:00:05.000000Z",
                           "snapshot_digest": proof["digest"], "previous_grant": GRANT}
        epoch = db.execute("SELECT generation,read_end,mode,grant_id FROM polar_admission_generation").fetchone()
        assert tuple(epoch) == (release["legacy_generation"], release["read_end"], "fenced", GRANT)
        assert tuple(db.execute("SELECT * FROM polar_admission_delivery WHERE delivery_id='legacy'").fetchone()) == old
        assert tuple(db.execute("SELECT * FROM polar_admission_effect WHERE delivery_id='legacy'").fetchone()) == old_effect
        assert [tuple(r) for r in db.execute("""SELECT delivery_id,canonical_delivery_id,outcome,active_count
               FROM polar_admission_delivery WHERE source='candidate' ORDER BY delivery_id""")] == [
                   ("alias", "legacy", "repeated", 1), ("create", "create", "applied", 1),
                   ("snapshot", "snapshot", "applied", 2), ("snapshot-alias", "snapshot", "repeated", 2)]
        assert tuple(db.execute("SELECT state_at,state_products FROM polar_admission_customer").fetchone()) == (
            CANDIDATE_TIME, '["2","3"]')
        assert tuple(db.execute("SELECT checkout_id FROM polar_admission_subscription WHERE subscription_id='new'").fetchone()) == ("new-checkout",)
        assert [tuple(r) for r in db.execute("""SELECT kind,status,evidence_sha256,evidence_json FROM polar_admission_effect
            WHERE delivery_id='create' ORDER BY kind""")] == [
                (kind, "disabled" if kind == "conversion" else "confirmed", "e" * 64, None)
                for kind in ("checkout_completion", "conversion", "subscription_created")]
        assert tuple(db.execute("SELECT id,access_token,updated_at FROM account").fetchone()) == (
            "member-link", "synthetic-new", 3071)
        assert tuple(db.execute("SELECT id,expires_at,token FROM session").fetchone()) == (
            "new-session", 8123, "synthetic-new")
        assert db.execute("SELECT count(*) FROM session").fetchone()[0] == 1
        assert tuple(db.execute("SELECT id,user_id,email_start_sequence FROM saved_search").fetchone()) == (
            "member-search", "member", 1)
        assert db.execute("SELECT count(*) FROM saved_search").fetchone()[0] == 1
        assert tuple(db.execute("SELECT id,status,publication_sequence,delivered_at FROM search_notification_intent").fetchone()) == (
            "member-intent", "delivered", 1, 3213)
        assert tuple(db.execute("SELECT user_id,channel,delivered_at FROM search_notification_delivery").fetchone()) == (
            "member", "email", 3213)
        assert db.execute("SELECT max(publication_sequence) FROM ingestion_run").fetchone()[0] == 1
        assert db.execute("SELECT seq FROM sqlite_sequence WHERE name='vehicle_change_v2'").fetchone()[0] == 23
        assert db.execute("SELECT COUNT(*) FROM user").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM billing_operation").fetchone()[0] == 0
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    assert retry["authChanges"] == retry["applied"] == retry["billing"]["applied"] == 0
    print(compact({"tables": proof["tables"], "releaseRevision": release["writer_revision"],
                   "digest": proof["digest"], "preservedLegacyDeliveries": 1, "candidateDeliveries": 4,
                   "settlements": 5, "repeatJournalChanges": 0}))


if sys.argv[1] == "source":
    legacy_source(*map(Path, sys.argv[2:]))
elif sys.argv[1] == "receipt":
    receipt(Path(sys.argv[2]), *sys.argv[3:])
elif sys.argv[1] == "judge":
    judge()
elif sys.argv[1] == "later":
    with sqlite3.connect("file:recovery.sqlite?mode=ro", uri=True) as db:
        proof = snapshot(db)
        report = json.loads(Path("later.json").read_text())["admission"]
        repeated = json.loads(Path("later-retry.json").read_text())["admission"]
        release = json.loads(Path("later-release.json").read_text())
        assert report["added"] == 1 and repeated["added"] == 0
        assert proof["digest"] == report["digest"] == repeated["digest"] == release["snapshot_digest"]
        assert release["read_end"] == "2024-01-01T00:00:06.000000Z" and release["previous_grant"] == GRANT
        assert tuple(db.execute("""SELECT canonical_delivery_id,received_at FROM polar_admission_delivery
            WHERE delivery_id='later'""").fetchone()) == ("snapshot", "2024-01-01T00:00:05.100001Z")
        print(compact({"laterRevision": release["writer_revision"], "added": report["added"],
                       "retryAdded": repeated["added"], "digest": proof["digest"]}))
else:
    raise ValueError("Unknown receipt-transfer fixture command.")
