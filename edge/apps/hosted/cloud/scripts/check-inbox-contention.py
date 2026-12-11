"""Hold the first claim open until PostgreSQL observes the second claimant waiting."""

import os
import subprocess
import time
from pathlib import Path

pg = [str(Path(os.environ["TEST_PG_BIN"]) / "psql"), "-XqAt", "-v", "ON_ERROR_STOP=1",
      "-h", os.environ["TEST_PG_SOCKET"], "-d", "postgres"]

def query(statement):
    return subprocess.check_output(pg, input=statement, text=True).strip()

query("""
    INSERT INTO auth."user"(id,name,email) VALUES('contended','Synthetic','contended@example.invalid');
    INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled)
      VALUES('contended','contended','T','','{}',true);
    INSERT INTO alerts.search_alert_check VALUES('contended','2001-01-02','complete',now(),NULL,now(),now(),now());
    INSERT INTO alerts.search_notification_intent(id,alert_check_id,publication_sequence,saved_search_id,
      user_id,channel,search_match_version,channel_config_version,payload)
      VALUES('contended','contended',1,'contended','contended','email',1,1,'{}');
""")
claim = "SELECT count(*) FROM alerts.claim_inbox_group('email',md5('{}')::uuid,'2001-01-02T20:00:00Z');"
with subprocess.Popen(pg, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as first:
    first.stdin.write("BEGIN;\n" + claim.format("first") + "\n")
    first.stdin.flush()
    assert first.stdout.readline().strip() == "1"
    with subprocess.Popen([*pg, "-c", claim.format("second")], stdout=subprocess.PIPE, text=True,
                          env={**os.environ, "PGAPPNAME":"test-inbox-second-claim"}) as second:
        try:
            for attempt in range(100):
                if query("SELECT count(*) FROM pg_stat_activity WHERE application_name='test-inbox-second-claim' AND wait_event='advisory'") == "1":
                    break
                time.sleep(0.02)
            else:
                raise RuntimeError("The second inbox claimant never waited for the channel lock.")
        finally:
            first.stdin.write("COMMIT;\n\\q\n")
            first.stdin.flush()
        assert second.communicate(timeout=10)[0].strip() == "0" and second.returncode == 0
    assert first.wait(timeout=10) == 0
assert query("SELECT count(*) FROM alerts.inbox_state WHERE saved_search_id='contended'") == "1"
query("""DELETE FROM auth."user" WHERE id='contended';
         DELETE FROM alerts.search_alert_check WHERE id='contended';""")
print("Verified overlapping independent PostgreSQL sessions claim one digest exactly once.")
