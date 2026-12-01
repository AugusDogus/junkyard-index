"""Call the compiled private API Worker with a disposable PG socket and outbound disabled."""

import getpass
import json
import os
import secrets
import socket
import subprocess
import tempfile
import time
from pathlib import Path

from workerd_fixture import request, worker, workerd


db = Path(os.environ["TEST_PG_SOCKET"]) / ".s.PGSQL.5432"
if not db.is_socket():
    raise RuntimeError("Run the inbox Worker rehearsal with disposable Postgres.")
oracle = secrets.token_hex(32)
key = secrets.token_hex(32)
route = "/internal/alerts/test-inbox"
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]

with tempfile.TemporaryDirectory(prefix="jyi-inbox-worker-") as root:
    fixture = Path(root)
    bindings = f'''(name="Account",service="deny"),(name="PARALLEL_ORACLE_KEY",text="{oracle}"),
        (name="PARALLEL_ALERT_TEST_INBOX_KEY",text="{key}"),(name="DatabaseConnection", hyperdrive=(designator="db",
        database="postgres", user={json.dumps(getpass.getuser())}, password="fixture", scheme="postgresql"))'''
    api = worker(fixture, "Api", bindings)
    config = fixture / "workers.capnp"
    config.write_text(f'''using Workerd = import "/workerd/workerd.capnp";
        const config :Workerd.Config = (services=[{api},(name="deny",network=(allow=[])),
        (name="db",external=(address="unix:{db}",tcp=()))],
        sockets=[(name="http",address="127.0.0.1:{port}",http=(),service="Api")]);''')
    with subprocess.Popen([str(workerd), "serve", str(config)], cwd=fixture) as server:
        try:
            for _ in range(100):
                if server.poll() is not None:
                    raise RuntimeError("Private API Worker failed to start.")
                try:
                    assert request(port, route, "POST")[0] == 401
                    break
                except ConnectionError:
                    time.sleep(0.05)
            else:
                raise RuntimeError("Private API Worker did not listen on loopback.")
            headers = {"Authorization": "Bearer " + oracle, "Content-Type": "application/json"}
            assert request(port, route, "POST", headers, '{"action":"deliver"}')[0] == 401
            headers["X-Alert-Inbox-Key"] = key
            for path, body in [(route, '{"action":"deliver","recipient":"synthetic"}'),
                               (route + "?recipient=synthetic", '{"action":"deliver"}'),
                               (route, '{"action":"send"}'), (route, "x" * 2048)]:
                assert request(port, path, "POST", headers, body)[0] == 400
            assert request(port, route, "GET", headers)[0] == 404
            status, response_headers, result = request(port, route, "POST", headers, '{"action":"match"}')
            assert status == 200 and response_headers["cache-control"] == "private, no-store"
            assert json.loads(result) == {"status":"unarmed","searchesProcessed":0,"intentsCreated":0,"deferredSearches":0}
            status, _, result = request(port, route, "POST", headers, '{"action":"deliver"}')
            empty = {"claimed":0,"captured":0,"cancelled":0,"retried":0}
            assert status == 200 and json.loads(result) == {"email":empty,"discord":empty}
            subprocess.run(["bun", "run", "verify:alert-inbox"], check=True)
            # A fresh owner has no daily cooldown from the earlier delivery fixture.
            subprocess.run([str(Path(os.environ["TEST_PG_BIN"]) / "psql"), "-Xq", "-v", "ON_ERROR_STOP=1",
                            "-h", os.environ["TEST_PG_SOCKET"], "-d", "postgres"], check=True, input="""
              UPDATE billing.polar_generation SET read_start=now()-interval '2 hours',read_end=now()-interval '1 hour';
              UPDATE inventory.search_visibility SET captured_at=floor(extract(epoch FROM now()-interval '1 minute')*1000);
              UPDATE alerts.search_notification_intent SET status='cancelled',cancelled_at=now() WHERE id='collision';
              INSERT INTO auth."user"(id,name,email) VALUES('worker','Synthetic','worker@example.invalid');
              INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled)
                VALUES ('worker-search','worker','Worker','','{}',true);
              INSERT INTO billing.polar_customer(user_id,customer_id,tier) VALUES('worker','worker-customer','full');
              INSERT INTO alerts.search_notification_intent(id,alert_check_id,publication_sequence,saved_search_id,
                user_id,channel,search_match_version,channel_config_version,payload)
                VALUES('worker-intent','legacy',5,'worker-search','worker','email',1,1,
                  '{"searchId":"worker-search","searchName":"Worker","searchUrl":"https://test-inbox.invalid/search","query":"","match":{"count":2,"previewVehicles":[]}}');
              INSERT INTO alerts.search_alert_check(id,day,status,checked_through,started_at,last_progress_at)
                SELECT 'worker-day',to_char((now() AT TIME ZONE 'UTC')-interval '7 hours','YYYY-MM-DD'),'complete',now(),now(),now()
                ON CONFLICT(day) DO NOTHING;
            """, text=True)
            status, _, result = request(port, route, "POST", headers, '{"action":"deliver"}')
            assert status == 200, status
            assert json.loads(result) == {"email":{**empty,"claimed":1,"captured":1},"discord":empty}
            status, _, result = request(port, route, "POST", headers, '{"action":"deliver"}')
            assert status == 200 and json.loads(result) == {"email":empty,"discord":empty}
            print("Verified a paid inbox capture and replay through the compiled API with outbound disabled.")
        finally:
            server.terminate()
            server.wait(timeout=10)
