"""Drive native scheduled events through the compiled API and check disposable Postgres."""

import getpass
import json
import os
import secrets
import subprocess
import tempfile
from pathlib import Path

from workerd_fixture import worker, workerd


socket = Path(os.environ["TEST_PG_SOCKET"]) / ".s.PGSQL.5432"
if not socket.is_socket():
    raise RuntimeError("Run the schedule rehearsal with disposable Postgres.")

oracle = secrets.token_hex(32)
key = secrets.token_hex(32)
match = ["40 * * * *", "2025-11-30T18:40:00Z"]
deliver = ["*/15 * * * *", "2025-11-30T18:45:00Z"]
later = ["*/15 * * * *", "2025-11-30T19:00:00Z"]


def query(expression):
    return json.loads(
        subprocess.check_output(
            [str(Path(os.environ["TEST_PG_BIN"]) / "psql"), "-XAt", "-v", "ON_ERROR_STOP=1",
             "-h", str(socket.parent), "-d", "postgres", "-c", expression],
            text=True,
        )
    )


def counts():
    return query("""SELECT json_build_array(
      (SELECT count(*) FROM alerts.inbox_check),
      (SELECT count(*) FROM alerts.inbox_intent),
      (SELECT count(*) FROM alerts.inbox_state),
      (SELECT count(*) FROM alerts.inbox_receipt),
      (SELECT count(*) FROM alerts.transfer_event),
      (SELECT count(*) FROM alerts.search_notification_intent),
      (SELECT count(*) FROM alerts.search_notification_delivery))""")


def fire(events, enabled=True, inbox_key=key):
    with tempfile.TemporaryDirectory(prefix="jyi-alert-schedule-") as scratch:
        fixture = Path(scratch)
        (fixture / "judge.js").write_text("""
            export default {
              async test(_, env) {
                for (const [cron, timestamp] of env.EVENTS) {
                  const result = await env.API.scheduled({cron, scheduledTime: new Date(timestamp)});
                  if (result.outcome !== "ok") throw new Error("Native scheduled event failed");
                }
              }
            };
        """)
        bindings = [
            '(name="Account",service="deny")',
            f'(name="PARALLEL_ORACLE_KEY",text="{oracle}")',
            f'(name="DatabaseConnection",hyperdrive=(designator="db",database="postgres",'
            f'user={json.dumps(getpass.getuser())},password="fixture",scheme="postgresql"))',
        ]
        if enabled:
            bindings.append('(name="PARALLEL_ALERT_TEST_INBOX_CRON_ENABLED",text="true")')
        if inbox_key is not None:
            bindings.append(f'(name="PARALLEL_ALERT_TEST_INBOX_KEY",text="{inbox_key}")')
        api = worker(fixture, "Api", ",".join(bindings))
        event_binding = json.dumps(json.dumps(events))
        (fixture / "worker.capnp").write_text(f'''using W = import "/workerd/workerd.capnp";
          const config :W.Config = (services=[{api},(name="deny",network=(allow=[])),
          (name="db",external=(address="unix:{socket}",tcp=())),
          (name="judge",worker=(compatibilityDate="2026-09-08",globalOutbound="deny",
            compatibilityFlags=["service_binding_extra_handlers"],
            modules=[(name="judge.js",esModule=embed "judge.js")],
            bindings=[(name="API",service="Api"),(name="EVENTS",json={event_binding})]))]);''')
        subprocess.run(
            [str(workerd), "test", "--experimental", "worker.capnp", "judge"],
            cwd=fixture, check=True, timeout=30,
        )


subprocess.run(["bun", "run", "seed:alert-schedule"], check=True)
for settings in ({"enabled": False}, {"inbox_key": None}, {"inbox_key": oracle}):
    fire([match, deliver], **settings)
    assert counts() == [0, 0, 0, 0, 0, 0, 0], "A disabled schedule changed Postgres."

fire([deliver])
assert counts() == [0, 0, 0, 0, 0, 0, 0], "An empty queue changed Postgres."

fire([match, match])
assert counts() == [1, 4, 0, 0, 0, 0, 0], "Matching must create each expected channel intent once."
assert query("""SELECT json_agg(json_build_array(status,publication_sequence,deferred_searches))
    FROM alerts.inbox_check""") == [["complete", 41, 0]]
assert query("""SELECT json_agg(json_build_array(saved_search_id,channel) ORDER BY saved_search_id,channel)
    FROM alerts.inbox_intent""") == [
        ["full", "discord"], ["full", "email"], ["lite", "discord"], ["lite", "email"],
    ]
assert query("""SELECT json_agg(DISTINCT payload::jsonb->'match'->'count')
    FROM alerts.inbox_intent""") == [2]
assert query("""SELECT json_agg(DISTINCT previews.vehicle->>'vin' ORDER BY previews.vehicle->>'vin')
    FROM alerts.inbox_intent, jsonb_array_elements(payload::jsonb->'match'->'previewVehicles') previews(vehicle)
    """) == ["1TEST0000000000001", "1TEST0000000000002"]

fire([deliver, later])
assert counts() == [1, 4, 4, 2, 0, 0, 0], "Only the two paid channel messages belong in the inbox."
assert query("""SELECT json_agg(json_build_array(saved_search_id,channel,status,attempts,reason)
    ORDER BY saved_search_id,channel) FROM alerts.inbox_state""") == [
        ["full", "discord", "delivered", 1, None],
        ["full", "email", "delivered", 1, None],
        ["lite", "discord", "cancelled", 1, "alert_entitlement_missing"],
        ["lite", "email", "cancelled", 1, "alert_entitlement_missing"],
    ]
assert query("""SELECT json_agg(json_build_array(channel, message->>'subject',
    message->'embeds'->0->>'description', message->'embeds'->1->>'title', message->>'enforce_nonce',
    entitlement_digest, message::text ~ 'fixture-(full|lite)') ORDER BY channel) FROM alerts.inbox_receipt
    """) == [
        ["discord", None, 'Found **2** new vehicles matching your search for "Corolla".',
         "2005 Toyota Corolla", "true", "f" * 64, False],
        ["email", "Daily saved search update: 2 new vehicles", None, None, None, "f" * 64, False],
    ]
receipts = query("SELECT json_agg(to_jsonb(r) ORDER BY channel,delivery_key) FROM alerts.inbox_receipt r")
fire([match, deliver, later])
assert counts() == [1, 4, 4, 2, 0, 0, 0], "Replay created additional state or captures."
assert query("SELECT json_agg(to_jsonb(r) ORDER BY channel,delivery_key) FROM alerts.inbox_receipt r") == receipts
print(json.dumps({"indexed": 8, "matched": 2, "intents": 4, "captures": 2, "cancelled": 2,
                  "deferred": 0, "replayCaptures": 0, "customerLedgerWrites": 0}))
