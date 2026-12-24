"""Rehearse saved-search ownership and alert permissions through the compiled Workers."""

import base64
import getpass
import hmac
import json
import os
import secrets
import socket
import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote
from uuid import uuid4

from workerd_fixture import cloud, request, wait_until_ready, worker, workerd


database = "jyi_saved_search_fixture"
pg_socket = Path(os.environ["TEST_PG_SOCKET"])
pg_bin = Path(os.environ["TEST_PG_BIN"])
assert (pg_socket / ".s.PGSQL.5432").is_socket()
key = secrets.token_hex(32)
signer = secrets.token_hex(32)
nonce = str(uuid4())
path = "/api/dashboard/saved-searches"


def sql(statement, *, target_db=database, **arguments):
    command = [str(pg_bin / "psql"), "-XAt", "-v", "ON_ERROR_STOP=1", "-h", str(pg_socket),
               "-d", target_db]
    for name, value in arguments.items():
        command += ["-v", f"{name}={value}"]
    return subprocess.run(command, input=statement, capture_output=True, text=True,
                          check=True).stdout.strip()


def seed_session(user):
    token = secrets.token_hex(32)
    sql("""INSERT INTO auth."user"(id,name,email) VALUES (:'user',:'user',:'user' || '@example.invalid');
           INSERT INTO auth.session(id,user_id,token,updated_at,expires_at)
           VALUES (:'id',:'user',:'token',now(),now()+interval '1 hour');""",
        user=user, id=str(uuid4()), token=token)
    signature = base64.b64encode(hmac.digest(signer.encode(), token.encode(), "sha256")).decode()
    return "__Secure-better-auth.session_token=" + quote(token + "." + signature, safe="")


@contextmanager
def compiled_workers(marker, target_db=database, *, public_reads=False):
    with tempfile.TemporaryDirectory(prefix="jyi-saved-search-worker-") as directory:
        fixture = Path(directory)
        assets = fixture / "assets"
        (assets / "build-data").mkdir(parents=True)
        (assets / "build-data/search-browse.json").write_text(json.dumps({
            "regions": [{"name": "Release Region", "href": "/junkyards/release-region"}], "makes": []
        }))
        verification = {"environment": "verification", "release": "saved-search-rehearsal"}
        sink = "http://127.0.0.1:9"
        sentry = json.dumps(json.dumps({**verification, "dsn": "http://synthetic@127.0.0.1:9/1"}))
        posthog = json.dumps(json.dumps({**verification, "host": sink, "token": "phc_testlocal"}))
        read_binding = '(name="JUNKYARD_READ_INGRESS",text="http://localhost"),' if public_reads else ""
        marketing = worker(fixture, "Marketing", f'''
          (name="Account",service="Account"),(name="Dashboard",service="Dashboard"),
          (name="ASSETS",service="assets"),(name="Api",service="Api"),{read_binding}
          (name="JUNKYARD_WORKER_SENTRY",text={sentry}),
          (name="JUNKYARD_BUYER_POSTHOG",text={posthog}),
          (name="PARALLEL_ORACLE_KEY",text="{key}")''', outbound="fixtureOutbound")
        dashboard = worker(fixture, "Dashboard", f'(name="JUNKYARD_WORKER_SENTRY",text={sentry})',
                           outbound="fixtureOutbound")
        catalog = json.dumps(json.dumps({"token": "fixture-read", "liteMonthly": "lite", "liteAnnual": "lite-year",
                                         "fullMonthly": "full", "fullAnnual": "full-year"}))
        fixture_binding = f'(name="PARALLEL_SAVED_SEARCH_FIXTURE",text="{marker}"),' if marker else ""
        account = worker(fixture, "Account", f'''{fixture_binding}
          (name="JUNKYARD_WORKER_SENTRY",text={sentry}),
          (name="PARALLEL_AUTH_SECRET",text="{signer}"),
          (name="PARALLEL_UNSUBSCRIBE_SECRET",text="{secrets.token_hex(32)}"),
          (name="PARALLEL_POLAR_SANDBOX_READ",text={catalog}),
          (name="DatabaseConnection",hyperdrive=(designator="db",database="{target_db}",
            user={json.dumps(getpass.getuser())},password="fixture",scheme="postgresql"))''', outbound="fixtureOutbound")
        api = worker(fixture, "Api", f'''(name="Account",service="Account"),
          (name="PARALLEL_ORACLE_KEY",text="{key}"),
          (name="DatabaseConnection",hyperdrive=(designator="db",database="{target_db}",
            user={json.dumps(getpass.getuser())},password="fixture",scheme="postgresql"))''')
        (fixture / "outbound.js").write_text("""export default { async fetch(request) {
          const url = new URL(request.url);
          if (url.origin === 'http://127.0.0.1:9' && request.method === 'POST') {
            if (url.pathname === '/batch/') {
              const batch = await request.json();
              const event = batch.batch[0];
              const ok = batch.api_key === 'phc_testlocal' && batch.batch.length === 1 &&
                event.event === 'search_empty' && event.properties.result_count === 0 &&
                event.properties.release === 'saved-search-rehearsal' && event.properties.environment === 'verification' &&
                event.properties.$process_person_profile === false && event.properties.$ip === null;
              return new Response(null,{status:ok ? 204 : 422});
            }
            if (url.pathname === '/api/1/envelope/') return new Response(null,{status:200});
          }
          if (url.hostname !== 'sandbox-api.polar.sh' || request.method !== 'GET' ||
            request.headers.get('authorization') !== 'Bearer fixture-read') return new Response(null,{status:403});
          const match = /^\\/v1\\/customers\\/external\\/(full|lite|free|unconfirmed)\\/state$/u.exec(url.pathname);
          if (match) {
            if (match[1] === 'unconfirmed') return new Response(null,{status:503});
            return Response.json({active_subscriptions:match[1] === 'free' ? [] : [{product_id:match[1]}]});
          }
          if (url.pathname === '/v1/subscriptions/' && url.searchParams.get('external_customer_id') === 'free')
            return Response.json({items:[],pagination:{max_page:1}});
          return new Response(null,{status:404});
        } }""")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
            with socket.socket() as api_listener:
                api_listener.bind(("127.0.0.1", 0))
                api_port = api_listener.getsockname()[1]
        capnp = fixture / "workers.capnp"
        capnp.write_text(f'''using Workerd = import "/workerd/workerd.capnp";
          const config :Workerd.Config = (services = [{marketing},{account},{dashboard},{api},
            (name="fixtureOutbound",worker=(compatibilityDate="2026-09-08",globalOutbound="deny",
              modules=[(name="fixture.js",esModule=embed "outbound.js")])),
            (name="assets",disk=(path={json.dumps(str(assets))})),(name="deny",network=(allow=[])),
            (name="db",external=(address="unix:{pg_socket}/.s.PGSQL.5432",tcp=()))],
            sockets=[(name="http",address="127.0.0.1:{port}",http=(),service="Marketing"),
                     (name="api",address="127.0.0.1:{api_port}",http=(),service="Api")]);''')
        with subprocess.Popen([str(workerd), "serve", str(capnp)], cwd=fixture) as server:
            try:
                wait_until_ready(server, port)
                yield port, api_port
            finally:
                server.terminate()
                server.wait(timeout=10)


def exercise(port, cookies):
    origin = f"http://127.0.0.1:{port}"
    checks = 0

    def call(user, status, body=None, *, headers=None):
        nonlocal checks
        options = {"authorization": "Bearer " + key, "cookie": cookies.get(user, "")}
        if body is not None:
            options.update({"origin": origin, "content-type": "application/json"})
        options.update(headers or {})
        actual, fields, raw = request(port, path, "POST" if body is not None else "GET",
                                      options, json.dumps(body) if body is not None else None)
        assert actual == status, (user, body, actual, status, raw[: 350])
        assert fields.get("cache-control") == "private, no-store"
        checks += 1
        return json.loads(raw) if raw else None

    draft = {"name": "Volvo in Stockton", "query": "Volvo", "filters": {"salvageYards": ["Pick-n-Pull, Stockton"]}}
    create = {"action": "create", **draft}
    call("full", 401, headers={"authorization": ""})
    call("guest", 401)
    call("full", 401, headers={"cookie": cookies["full"] + "bad"})
    for user in cookies:
        state = call(user, 200)
        assert state == {"owner": "candidate", "tier": user, "discordReady": False, "searches": []}, state
    call("full", 415, create, headers={"content-type": "text/plain"})
    call("free", 400, {**create, "userId": "full", "tier": "full"})
    call("full", 400, {**create, "filters": {"unsupported": "value"}})
    call("free", 403, {**create, "emailAlertsEnabled": True}, headers={"x-user-id": "full", "x-plan": "full"})
    call("unconfirmed", 503, create)
    call("guest", 401, create)
    call("lite", 403, {**create, "emailAlertsEnabled": True})
    call("full", 412, {**create, "discordAlertsEnabled": True})
    call("full", 403, create, headers={"origin": "https://foreign.example.invalid"})
    call("full", 403, create, headers={"origin": ""})
    call("full", 415, create, headers={"content-type": "text/plain"})
    call("full", 400, {**create, "userId": "lite"})
    call("full", 400, {**create, "filters": {"expression": "make:volvo"}})
    call("full", 400, {**create, "name": ""})
    # Paid mutations must never anchor an alert to zero while the transfer is unarmed.
    assert sql("SELECT alerts.current_publication_sequence() IS NULL") == "t"
    call("full", 503, {**create, "emailAlertsEnabled": True})
    assert sql("SELECT count(*) FROM alerts.saved_search") == "0"
    sql("""INSERT INTO alerts.transfer_generation
             (singleton,generation,auth_generation,dependency_digest,source_sequence,current_sequence,
              projected_change,allocated_change)
           VALUES (true,'fixture','auth','digest',17,17,5,7)""")
    assert sql("SELECT alerts.current_publication_sequence()") == "17"
    free_id = call("free", 200, create)["id"]
    call("free", 403, create, headers={"x-user-id": "full", "x-plan": "full"})
    call("free", 403, {"action": "copy", "id": free_id, "name": "Second free search"})
    call("free", 403, {"action": "alerts", "id": free_id, "channel": "email", "enabled": True})
    lite_id = call("lite", 200, create)["id"]
    full_id = call("full", 200, {**create, "emailAlertsEnabled": True})["id"]
    assert len({free_id, lite_id, full_id}) == 3
    assert sql("SELECT email_start_sequence,discord_start_sequence FROM alerts.saved_search WHERE id=:'id'",
               id=full_id) == "17|17"
    for user, row_id in [("free", free_id), ("lite", lite_id), ("full", full_id)]:
        [row] = call(user, 200)["searches"]
        assert row == {"id": row_id, **draft, "emailAlertsEnabled": user == "full",
                       "discordAlertsEnabled": False}, row
    call("lite", 200, {"action": "delete", "id": full_id})
    assert len(call("full", 200)["searches"]) == 1
    call("lite", 404, {"action": "copy", "id": full_id, "name": "Foreign"})
    call("lite", 404, {"action": "update", "id": full_id, **draft})
    call("full", 404, {"action": "alerts", "id": lite_id, "channel": "email", "enabled": True})
    call("full", 404, {"action": "copy", "id": lite_id, "name": "Foreign"})
    call("full", 412, {"action": "alerts", "id": full_id, "channel": "discord", "enabled": True})
    call("lite", 403, {"action": "alerts", "id": lite_id, "channel": "email", "enabled": True})
    call("full", 200, {"action": "update", "id": full_id, **draft, "name": "Renamed"})
    assert sql("SELECT search_match_version FROM alerts.saved_search WHERE id=:'id'", id=full_id) == "1"
    copy = call("full", 200, {"action": "copy", "id": full_id, "name": "Second search"})["id"]
    assert copy not in (full_id, lite_id)
    copied = next(row for row in call("full", 200)["searches"] if row["id"] == copy)
    assert copied["filters"] == draft["filters"] and not copied["emailAlertsEnabled"] and not copied["discordAlertsEnabled"]
    sql("""UPDATE auth."user" SET discord_id='fixture-discord',discord_app_installed=true WHERE id='full'""")
    assert call("full", 200)["discordReady"] is True
    sql("""INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
           VALUES ('fixture','yard','Fixture Yard','Dayton','OH',1)""")
    publish = """INSERT INTO inventory.crawl_publication
                   (source,yard,day,started_at,digest,accepted,observed,committed_at)
                 VALUES ('fixture','yard','2026-11-02',3,repeat('b',64),1,1,4)
                 ON CONFLICT DO NOTHING"""
    sql(publish)
    assert sql("SELECT alerts.current_publication_sequence()") == "18"
    sql(publish)
    assert sql("""SELECT alerts.current_publication_sequence(),count(*) FROM alerts.search_publication
                  WHERE source='fixture' AND yard='yard' AND sequence=18""") == "18|1"
    call("full", 200, {"action": "alerts", "id": full_id, "channel": "discord", "enabled": True})
    assert sql("""SELECT email_start_sequence,discord_start_sequence FROM alerts.saved_search WHERE id=:'id'""",
               id=full_id) == "17|18"
    call("full", 200, {"action": "update", "id": full_id, **draft, "query": "Ford"})
    assert sql("""SELECT search_match_version,email_start_sequence,discord_start_sequence
                  FROM alerts.saved_search WHERE id=:'id'""", id=full_id) == "2|18|18"
    for user, row_id in [("free", free_id), ("full", copy), ("full", full_id), ("lite", lite_id)]:
        assert call(user, 200, {"action": "delete", "id": row_id}) == {"id": row_id}
    free_replacement = call("free", 200, create)["id"]
    assert call("free", 200, {"action": "delete", "id": free_replacement}) == {"id": free_replacement}
    assert sql("SELECT count(*) FROM alerts.saved_search") == "0"
    assert sql("SELECT count(*) FROM alerts.search_notification_intent") == "0"
    status, _, empty = request(port, "/api/buyer-telemetry", "POST",
                               {"origin":origin, "content-type":"application/json"},
                               json.dumps({"documentId": str(uuid4()), "event":"search_empty",
                                           "properties":{"query_length":5,"result_count":0}}))
    assert status == 204 and not empty, (status, empty)
    return checks + 1


subprocess.run([str(pg_bin / "createdb"), "-h", str(pg_socket), database], check=True)
subprocess.run(["bun", "src/migrate.ts"], cwd=cloud, check=True,
               env={**os.environ, "PG_MIGRATION_URL": f"postgresql://{getpass.getuser()}@localhost/{database}?host={pg_socket}"})
sql("ALTER DATABASE jyi_saved_search_fixture SET junkyard.saved_search_fixture TO :'nonce'", nonce=nonce)
cookies = {user: seed_session(user) for user in ("free", "lite", "full", "unconfirmed")}
# A valid nonce, legal data, sessions and schema in a different local database must still be refused.
wrong_db = "jyi_wrong_saved_search_fixture"
subprocess.run([str(pg_bin / "createdb"), "-h", str(pg_socket), "-T", database, wrong_db], check=True)
sql("""ALTER DATABASE jyi_wrong_saved_search_fixture SET junkyard.saved_search_fixture TO :'nonce';""", nonce=nonce)
for marker, target_db, expected in [(None, database, "vercel"), (str(uuid4()), database, "unavailable"),
                                    (nonce, wrong_db, "unavailable")]:
    with compiled_workers(marker, target_db) as (port, _):
        headers = {"authorization": "Bearer " + key, "cookie": cookies["full"]}
        status, _, raw = request(port, path, headers=headers)
        if expected == "vercel":
            assert status == 200 and json.loads(raw) == {"owner": "vercel"}, (status, raw)
            for document in ("/settings/searches", "/saved-searches/one/edit"):
                for method in ("GET", "HEAD"):
                    status, fields, raw = request(port, document, method, headers)
                    assert status == 307 and fields["location"] == "https://junkyardindex.com" + document
                    assert fields["cache-control"] == "private, no-store" and not raw
                status, fields, _ = request(port, document, headers={"authorization": "Bearer " + key})
                assert status == 307 and fields["location"] == "/auth/sign-in?returnTo=" + quote(document, safe="")
        else:
            assert status == 503, (status, raw)
        headers.update({"origin": f"http://127.0.0.1:{port}", "content-type": "application/json"})
        status, _, raw = request(port, path, "POST", headers, json.dumps({"action": "create", "query": "",
                                  "filters": {}, "name": "Forbidden"}))
        assert status == (409 if expected == "vercel" else 503), (status, raw)
        assert sql("SELECT count(*) FROM alerts.saved_search", target_db=target_db) == "0"
with compiled_workers(nonce, public_reads=True) as (port, api_port):
    public = {"Host": "localhost"}
    sql("""INSERT INTO inventory.search_visibility VALUES (true,0,'[]','[{"source":"alshned","publishedAt":null}]');
           INSERT INTO inventory.directory_sitemap(kind,entries,projection_sequence,captured_at,capture_sha256,region_pages)
           VALUES ('hubs','[]',0,0,repeat('0',64),'{"regions":[{"name":"Fixture Region","slug":"fixture-region"}]}');
           INSERT INTO inventory.car_sitemap(singleton,paths,captured_at,projection_sequence,capture_sha256,make_catalog)
           VALUES (true,'{}',0,0,repeat('0',64),'{"pages":[],"routes":{}}');""")
    assert request(api_port, "/api/dashboard/search-browse")[0] == 401
    assert request(port, "/api/dashboard/search-browse")[0] == 401
    status, _, body = request(port, "/api/dashboard/search-browse", headers=public)
    assert status == 200 and json.loads(body)["regions"][0]["name"] == "Release Region", (status, body)
    status, _, body = request(port, "/search", headers=public)
    assert status == 200 and b"Release Region" in body and b"Fixture Region" not in body, (status, body[:160])
    for name, expected in ((None, 403), ("free", 403), ("full", 200)):
        headers = {**public, **({"cookie": cookies[name]} if name else {})}
        status, _, body = request(port, "/api/dashboard/search-filters", headers=headers)
        assert status == expected, (name, status, body[:160])
    for route in ("/internal/ready", "/internal/polar/shadow", "/api/dashboard/saved-searches"):
        assert request(port, route, headers=public)[0] == 404, route
    for route in ("/api/contact", "/api/request-yard", "/api/dashboard/saved-searches", "/api/unsubscribe", "/api/auth/sign-up"):
        assert request(port, route, "POST", {**public,"cookie":cookies["full"]})[0] == 405, route
    status, headers, _ = request(port, "/subscribe?tier=lite&interval=annual", headers=public)
    assert status == 307 and headers["location"] == "https://junkyardindex.com/subscribe?tier=full&interval=annual&from=lite"
    total = exercise(port, cookies)
print(json.dumps({"ownershipConfigurations": 4, "tiers": 4, "httpChecks": total + 12, "readIngressHttpChecks": 16,
                  "savedSearchesAfterCleanup": 0, "notificationIntents": 0,
                  "unarmedSequence": None, "armedSequence": 17, "publishedSequence": 18,
                  "replayedSequence": 18, "recordedPublications": 1, "telemetryFixtureReceipts": 1}))
