"""Compare archived pages, legacy tokens and cancellation through the compiled Workers."""
import gzip
import hashlib
import hmac
import http.client
import json
import os
import subprocess
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlencode


class Page(HTMLParser):
    def __init__(self, body):
        super().__init__(convert_charrefs=True)
        self.tags, self.words = [], []
        self.feed(body.decode())

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))

    def handle_data(self, text):
        self.words.append(text)


def social_metadata(body):
    tags = []
    for tag, attrs in Page(body).tags:
        name = attrs.get("property") or attrs.get("name") or ""
        if tag == "meta" and name.startswith(("og:", "twitter:")):
            tags.append((name, attrs.get("content")))
    return sorted(tags)


signer = os.environ["UNSUBSCRIBE_FIXTURE_SIGNER"].encode()
port = int(os.environ["ACCOUNT_FIXTURE_PORT"])
auth = {"authorization": "Bearer " + os.environ["ACCOUNT_FIXTURE_KEY"]}


def request(path, method="GET", headers=auth):
    client = http.client.HTTPConnection("127.0.0.1", port)
    try:
        client.request(method, path, headers=headers)
        response = client.getresponse()
        return response.status, dict(response.getheaders()), response.read()
    finally:
        client.close()


def sql(query):
    command = [os.environ["TEST_PG_BIN"] + "/psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-h",
               os.environ["TEST_PG_SOCKET"], "-d", "postgres"]
    return subprocess.run(command, input=query, text=True, capture_output=True, check=True).stdout.strip()


def query(identifier, scope="search"):
    key = signer if scope == "search" else hmac.digest(signer, b"junkyard-index:user-unsubscribe:key", "sha256")
    return "?" + urlencode({"id": identifier, "token": hmac.new(key, identifier.encode(), "sha256").hexdigest()})


owner, other, search = "unsub-owner", "unsub-other", "search/+?&%"
sql("""
INSERT INTO auth."user"(id,name,email) VALUES
 ('unsub-owner','Fixture','unsub-owner@example.invalid'),('unsub-other','Other','unsub-other@example.invalid');
INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled)
 VALUES ('search/+?&%','unsub-owner','A <button> & $&','car','[]',true,true),
 ('second','unsub-owner','Other search','','[]',true,false),('foreign','unsub-other','Untouched','','[]',true,false);
INSERT INTO alerts.search_alert_check VALUES ('check','2026-11-30','complete',now(),null,now(),now(),now());
INSERT INTO alerts.search_notification_intent(id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,
 search_match_version,channel_config_version,payload,status,claim_token,delivered_at) VALUES
 ('pending','check',1,'search/+?&%','unsub-owner','email',1,1,'{}','pending',null,null),
 ('sending','check',2,'search/+?&%','unsub-owner','email',1,1,'{}','sending','claim',null),
 ('sent','check',3,'search/+?&%','unsub-owner','email',1,1,'{}','delivered',null,now()),
 ('discord','check',1,'search/+?&%','unsub-owner','discord',1,1,'{}','pending',null,null);
""")
invalid = request("/unsubscribe")
assert invalid[0] == 200 and b"Invalid Link" in invalid[2]
archive = os.getenv("ACCOUNT_PAGE_ORACLE")
if archive:
    capture = Path(archive)
    row = next(r for r in json.loads((capture/"manifest.json").read_text()) if r["path"] == "/unsubscribe")
    old = gzip.decompress((capture/row["file"]).read_bytes())
    assert row["status"] == invalid[0] and hashlib.sha256(old).hexdigest() == row["sha256"]
    expected_social = social_metadata(old)
    assert expected_social and social_metadata(invalid[2]) == expected_social
    for raw in [old, invalid[2]]:
        page = Page(raw)
        assert "Unsubscribe | Junkyard Index" in page.words and "Invalid Link" in page.words
        assert "This unsubscribe link is invalid or has expired." in page.words
        assert [(a.get("href")) for tag,a in page.tags if tag=="a"]==["/"]
        assert [a.get("content") for tag,a in page.tags if tag=="meta" and a.get("name")=="robots"]==["noindex, nofollow"]
        assert all(a.get("rel")!="canonical" and a.get("type")!="application/ld+json" for _,a in page.tags)
token = query(search)
path = "/unsubscribe" + token
assert request(path,headers={})[0]==401
assert request("/unsubscribe?id=bad&token=no&done=1")[2]==invalid[2]
assert request("/api/unsubscribe?id=x&token=bad","POST")[0]==400
assert request("/api/unsubscribe-all"+token,"POST")[0]==400
assert request("/api/unsubscribe"+query("gone"),"POST")[0]==404
assert b"Not Found" in request("/unsubscribe"+query("gone"))[2]
assert b"&lt;button&gt; &amp; $&amp;" in request(path)[2] and b'<form method="post"' in request(path)[2]
assert request(path,"HEAD")[2]==b""
assert sql("SELECT email_alerts_enabled AND discord_alerts_enabled FROM alerts.saved_search WHERE id='search/+?&%'")=="t"
assert request(path,"POST",{**auth,"origin":"https://example.invalid"})[0]==403
status,headers,_=request(path,"POST")
loc={k.lower():v for k,v in headers.items()}["location"]
assert status==303 and loc.endswith("&done=1") and "✓ Unsubscribed" in request(loc)[2].decode()
assert "✓ Already Unsubscribed" in request(path)[2].decode()
assert sql("SELECT NOT email_alerts_enabled AND discord_alerts_enabled AND email_config_version=2 FROM alerts.saved_search WHERE id='search/+?&%'")=="t"
assert sql("SELECT id FROM alerts.search_notification_intent WHERE cancelled_at IS NOT NULL AND claim_token IS NULL ORDER BY id")=="pending\nsending"
assert request("/api/unsubscribe"+token,"POST")[0]==200
assert request("/api/unsubscribe-all"+query(owner,"user"),"POST")[0]==200
assert sql("SELECT id FROM alerts.saved_search WHERE email_alerts_enabled")=="foreign"
assert sql("SELECT count(*) FROM alerts.search_notification_intent WHERE status IN ('delivered','pending')")== "2"
print("Archived invalid link, four signed page states, both one-click scopes and isolated cancellation passed.")
