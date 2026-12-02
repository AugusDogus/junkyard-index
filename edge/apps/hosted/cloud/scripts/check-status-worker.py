"""Check public and private Marketing/API status over compiled Workerd and PostgreSQL."""

import getpass
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile

from workerd_fixture import request, wait_until_ready, worker, workerd

pg_socket = Path(os.environ["TEST_PG_SOCKET"])
pg_bin = Path(os.environ["TEST_PG_BIN"])
assert (pg_socket / ".s.PGSQL.5432").is_socket()
key = secrets.token_hex(32)
markers = ("synthetic-user-one", "synthetic-user-two", "private@example.invalid",
           "private-provider-response", "secret-alert-payload", key)


def sql(statement, **arguments):
    command = [str(pg_bin / "psql"), "-XAtq", "-v", "ON_ERROR_STOP=1",
               "-h", str(pg_socket), "-d", "postgres"]
    for name, value in arguments.items():
        command += ["-v", f"{name}={value}"]
    result = subprocess.run(command, input=statement, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout


def local_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


active = subprocess.check_output(["bun", "--no-env-file", "-e", """
    import { activeIngestionSources } from '@junkyard-index/inventory/source';
    console.log(JSON.stringify(activeIngestionSources));
"""], text=True).strip()
sql("""
    CREATE FUNCTION fixture_clock(hours int) RETURNS bigint LANGUAGE sql STABLE
      AS $$ SELECT trunc(extract(epoch FROM now() - make_interval(hours=>hours))*1000)::bigint $$;
    INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
      SELECT source,'fixture',source,'Fixture','IL',fixture_clock(0) FROM jsonb_array_elements_text(:'active'::jsonb) source;
    INSERT INTO inventory.accepted_census_baseline
      SELECT source,code,'fixture-run','fixture-source-run',fixture_clock(35),1,repeat('1',64) FROM inventory.yard;
    INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,
      state_abbr,lat,lng,first_seen_at,last_seen_at)
      VALUES ('fixture-vin','northwest',2000,'Ford','Focus','fixture','Fixture','Illinois','IL',0,0,fixture_clock(2),fixture_clock(1));
    INSERT INTO search.vehicle(vin,search_vin,source,location_code,service,make,make_aliases,year,known,
      arrival_ts,first_seen,alert_eligible,vin_tokens,search_tokens,words,card)
      VALUES ('fixture-vin','fixture-vin','northwest','fixture','unknown','Ford','{Ford}',2000,1,
        fixture_clock(1),fixture_clock(2),false,'{}','{}',''::tsvector,'{"objectID":"fixture-vin"}');
    INSERT INTO search.facet_count(source,location_code,service,make,make_aliases,year,vehicles)
      VALUES ('northwest','fixture','unknown','Ford','{Ford}',2000,1);
    SELECT search.verify_default_count();
    INSERT INTO auth."user"(id,name,email) VALUES
      ('synthetic-user-one','Fixture One','private@example.invalid'),
      ('synthetic-user-two','Fixture Two','other@example.invalid');
    INSERT INTO alerts.saved_search(id,user_id,name,query,filters) VALUES
      ('search-one','synthetic-user-one','Fixture search','','{}'),
      ('search-two','synthetic-user-two','Second fixture search','','{}');
    INSERT INTO alerts.transfer_generation VALUES(true,'fixture','auth-fixture','digest',0,0,0,0);
    INSERT INTO alerts.search_alert_check(id,day,status,checked_through,started_at,last_progress_at,completed_at)
      VALUES ('check',to_char((now() AT TIME ZONE 'UTC')-interval '31 hours','YYYY-MM-DD'),'complete',
        now()-interval '24 hours',now()-interval '25 hours',now()-interval '24 hours',now()-interval '24 hours');
""", active=active)

with tempfile.TemporaryDirectory(prefix="jyi-cutover-status-worker-") as directory:
    fixture = Path(directory)
    assets = fixture / "assets"
    assets.mkdir()
    public = worker(fixture, "Marketing", f'''
      (name="Account",service="assets"),(name="Dashboard",service="assets"),
      (name="ASSETS",service="assets"),(name="Api",service="Api"),
      (name="JUNKYARD_READ_INGRESS",text="http://localhost"),(name="PARALLEL_ORACLE_KEY",text="{key}")''')
    api = worker(fixture, "Api", f'''
      (name="Account",service="assets"),(name="PARALLEL_ORACLE_KEY",text="{key}"),
      (name="JUNKYARD_CUSTOMER_ALERTS_ENABLED",text="true"),
      (name="DatabaseConnection",hyperdrive=(designator="db",database="postgres",
        user={json.dumps(getpass.getuser())},password="fixture",scheme="postgresql"))''')
    market_port = local_port()
    api_port = local_port()
    config = fixture / "workers.capnp"
    config.write_text(f'''using Workerd = import "/workerd/workerd.capnp";
      const config :Workerd.Config = (services = [{public},{api},
        (name="assets",disk=(path={json.dumps(str(assets))})),(name="deny",network=(allow=[])),
        (name="db",external=(address="unix:{pg_socket}/.s.PGSQL.5432",tcp=()))],
        sockets=[(name="market",address="127.0.0.1:{market_port}",http=(),service="Marketing"),
                 (name="api",address="127.0.0.1:{api_port}",http=(),service="Api")]);''')

    with subprocess.Popen([workerd, "serve", str(config)], cwd=fixture) as server:
        try:
            wait_until_ready(server, market_port)
            assert request(market_port, "/api/status")[0] == 401
            assert request(api_port, "/api/status")[0] == 401
            assert request(market_port, "/api/status", "POST", {"Host": "localhost"})[0] == 405
            assert request(market_port, "/api/status/northwest", "HEAD", {"Host": "localhost"})[2] == b""
            assert request(market_port, "/api/status/northwest", headers={"Authorization":"Bearer " + key})[0] == 200

            def status(path, expected):
                actual, headers, body = request(market_port, path, headers={
                    "Host": "localhost", "Cookie": "fixture=private-provider-response",
                })
                assert actual == expected, (path, actual, expected, body)
                assert headers["cache-control"] == "private, no-store", headers
                assert headers["content-type"].startswith("application/json"), headers
                assert "set-cookie" not in headers
                assert all(mark.encode() not in body for mark in markers), body
                return json.loads(body)

            assert status("/api/status", 503)["status"] == "unavailable"
            sql("""
              INSERT INTO inventory.source_pause VALUES
                (true,fixture_clock(0),'["michigantruck","upullitne"]','[]');
              UPDATE inventory.accepted_census_baseline SET published_at=fixture_clock(37)
                WHERE source='michigantruck';
            """)
            incumbent_roster = status("/api/status", 200)
            assert incumbent_roster["paused"] == ["michigantruck"], incumbent_roster
            assert incumbent_roster["checked"] == 91 and incumbent_roster["outageAfterStale"] == 19, incumbent_roster
            sql("""
              UPDATE inventory.source_pause SET flag_paused='["upullrparts","michigantruck"]';
              UPDATE inventory.accepted_census_baseline SET published_at=fixture_clock(37)
                WHERE source='upullrparts';
            """)
            sources = status("/api/status", 200)
            assert sources["status"] == "healthy" and sources["stale"] == [], sources
            assert sources["paused"] == ["upullrparts", "michigantruck"], sources
            assert sources["checked"] == len(json.loads(active)) - 2, sources
            assert status("/api/status/michigantruck", 503)["fresh"] is False
            sql("UPDATE inventory.source_pause SET captured_at=fixture_clock(1);")
            assert "Source pause controls" in status("/api/status", 503)["error"]
            sql("UPDATE inventory.source_pause SET captured_at=fixture_clock(-1);")
            assert status("/api/status", 503)["status"] == "unavailable"
            sql("""UPDATE inventory.source_pause SET captured_at=fixture_clock(0),
                flag_paused='["michigantruck","michigantruck"]';""")
            assert status("/api/status", 503)["status"] == "unavailable"
            assert status("/api/status/northwest", 200)["fresh"]
            sql("""UPDATE inventory.source_pause SET flag_paused='["upullrparts","michigantruck"]';""")
            assert status("/api/status/unknown-fixture", 404)["error"] == "Unknown ingestion source."
            assert status("/api/status/upullitne", 503)["retired"]
            assert status("/api/status/search", 200)["mode"] == "atomic"
            assert status("/api/status/alerts", 200)["status"] == "healthy"
            sql("UPDATE alerts.search_alert_check SET status='running',completed_at=NULL WHERE id='check';")
            assert status("/api/status/alerts", 503)["expectedDay"] is not None
            sql("UPDATE alerts.search_alert_check SET status='complete',completed_at=last_progress_at WHERE id='check';")

            sql("UPDATE inventory.accepted_census_baseline SET published_at=fixture_clock(37) WHERE source='northwest';")
            assert status("/api/status/northwest", 503)["fresh"] is False
            degraded = status("/api/status", 200)
            assert degraded["status"] == "degraded" and len(degraded["stale"]) == 1, degraded
            sql("""INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
              VALUES ('northwest','fixture',CURRENT_DATE,fixture_clock(2),repeat('2',64),1,1,fixture_clock(1));
              INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
              VALUES ('pratt','fixture',CURRENT_DATE,fixture_clock(0),repeat('4',64),1,1,fixture_clock(-1));""")
            assert status("/api/status/northwest", 200)["fresh"]
            assert status("/api/status/pratt", 200)["lastPublishedAt"] < status("/api/status/northwest", 200)["lastPublishedAt"]
            assert status("/api/status", 200)["stale"] == []
            sql("""UPDATE inventory.accepted_census_baseline SET published_at=fixture_clock(37)
              WHERE source IN (SELECT source FROM inventory.accepted_census_baseline
                WHERE source NOT IN ('northwest','michigantruck','upullrparts')
                ORDER BY source LIMIT :'threshold'::int);""",
                threshold=str(sources["outageAfterStale"]))
            stale = status("/api/status", 503)
            assert stale["status"] == "stale" and len(stale["stale"]) == sources["outageAfterStale"], stale

            sql("UPDATE search.facet_count SET vehicles=2;")
            assert status("/api/status/search", 503)["status"] == "unhealthy"
            sql("""UPDATE search.facet_count SET vehicles=1;
              SELECT search.verify_default_count();
              INSERT INTO alerts.search_notification_intent
              (id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,
               channel_config_version,payload,status,delivery_group_id,created_at)
              VALUES ('intent-one','check',1,'search-one','synthetic-user-one','email',1,1,
                'secret-alert-payload','pending','group-one',now()-interval '4 hours');""")
            assert status("/api/status/alerts", 503)["oldestDeliverableAt"] is not None
            sql("""UPDATE alerts.search_notification_intent
              SET status='cancelled',cancelled_at=now(),last_error='private-provider-response';""")
            assert status("/api/status/alerts", 503)["recentIntents"]["dropped"] == 1
            sql("""UPDATE alerts.search_notification_intent
              SET status='retry',cancelled_at=NULL,last_error='private-provider-response',attempts=3,next_attempt_at=now()+interval '1 hour';
              INSERT INTO alerts.search_notification_intent
              (id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,
               channel_config_version,payload,status,attempts,next_attempt_at)
              VALUES ('intent-two','check',1,'search-two','synthetic-user-two','email',1,1,
                'secret-alert-payload','retry',3,now()+interval '1 hour');""")
            assert status("/api/status/alerts", 503)["failingSends"] == [
                {"channel": "email", "intents": 2, "recipients": 2}
            ]
            sql("""UPDATE alerts.search_notification_intent SET status='delivered',delivered_at=now();
              UPDATE inventory.accepted_census_baseline SET published_at=fixture_clock(1);""")
            assert status("/api/status/alerts", 200)["recentIntents"]["delivered"] == 2
            assert status("/api/status/search", 200)["status"] == "healthy"
            assert status("/api/status", 200)["status"] == "healthy"
            sql("ALTER TABLE inventory.accepted_census_baseline RENAME TO missing_fixture_table;")
            unavailable = status("/api/status", 503)
            assert unavailable["status"] == "unavailable" and "missing_fixture_table" not in str(unavailable)
        finally:
            server.terminate()
            server.wait(timeout=10)

print(f"Source freshness checked {sources['checked']} active providers, outage threshold {sources['outageAfterStale']}.")
print("Compiled public/private status passed: source degradation/outage/recovery, atomic search receipt invalidation/recovery, overdue matching, aged/failed/recovered alert delivery and redaction.")
