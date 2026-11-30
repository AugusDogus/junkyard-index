"""Exercise the compiled Workers with a local Hyperdrive binding to disposable Postgres."""

import getpass
import gzip
import hashlib
import http.client
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from pathlib import Path

cloud = Path(__file__).resolve().parents[1]
edge = cloud.parents[2]
workerd = subprocess.check_output(
    ["node", "-p", """
        const { createRequire } = require("node:module");
        const alchemy = createRequire(require.resolve("alchemy/Cloudflare/Workers"));
        const runtime = createRequire(alchemy.resolve("@alchemy.run/cloudflare-runtime/package.json"));
        runtime.resolve("workerd/bin/workerd")
    """],
    cwd=cloud, text=True,
).strip()


def worker(fixture, name, bindings, outbound="deny"):
    main = "dashboard-dashboard.js" if name == "Dashboard" else name.lower() + ".js"
    bundle = cloud / ".alchemy" / "bundles" / (name + "Budget")
    if not (bundle / main).is_file():
        raise RuntimeError(f"Missing {name} bundle. Run bun run check in edge/ first.")
    files = [bundle / main, *sorted(file for file in bundle.glob("*.js") if file.name != main)]
    worker_dir = fixture / name
    worker_dir.mkdir()
    modules = []
    for file in files:
        shutil.copyfile(file, worker_dir / file.name)
        modules.append(f'(name = "{file.name}", esModule = embed "{name}/{file.name}")')
    return f'''(name = "{name}", worker = (compatibilityDate = "2026-09-08",
        compatibilityFlags = ["nodejs_compat", "no_brotli_content_encoding"],
        globalOutbound = "{outbound}", modules = [{",".join(modules)}], bindings = [{bindings}]))'''


def request(port, path, method="GET", headers=None):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        client.request(method, path, headers=headers or {})
        response = client.getresponse()
        return response.status, {k.lower(): v for k, v in response.getheaders()}, response.read()
    finally:
        client.close()


def compare_pages(archive, port, auth):
    manifest = json.loads((archive / "manifest.json").read_text())
    pages = [row for row in manifest if row["origin"] == "https://junkyardindex.com"
             and row["path"].startswith(("/settings", "/subscribe", "/saved-searches/"))]
    assert len(pages) == 7
    for page in pages:
        raw = gzip.decompress((archive / page["file"]).read_bytes())
        assert hashlib.sha256(raw).hexdigest() == page["sha256"]
        path = page["path"]
        status, headers, body = request(port, path, headers=auth)
        assert status == page["status"] == 307 and headers["location"] == page["location"], path
        assert headers["cache-control"] == "private, no-store", path
        for pattern in (br"<title>([^<]+)</title>", br'<meta name="robots" content="([^"]+)"'):
            assert re.findall(pattern, body) == re.findall(pattern, raw), path
        for marker in (b'rel="canonical"', b'type="application/ld+json"'):
            assert marker not in raw and marker not in body, path
        head_status, head_headers, empty = request(port, path, "HEAD", auth)
        assert head_status == status and head_headers["location"] == headers["location"] and not empty, path
    print("Matched all seven archived guest redirects, document heads and HEAD responses.")


def wait_until_ready(server, port):
    for _ in range(100):
        if server.poll() is not None:
            raise RuntimeError("Account Worker startup failed.")
        try:
            status, _, _ = request(port, "/api/dashboard/viewer")
        except ConnectionError:
            time.sleep(0.05)
            continue
        assert status == 401, "The private viewer must require the stage credential."
        return
    raise RuntimeError("The private loopback listener did not become ready.")


database_socket = Path(os.environ["TEST_PG_SOCKET"]) / ".s.PGSQL.5432"
if not database_socket.is_socket():
    raise RuntimeError("Run check:account-worker with its disposable Postgres socket.")
key = secrets.token_hex(32)
signer = secrets.token_hex(32)
unsubscribe_signer = secrets.token_hex(32)
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]

with tempfile.TemporaryDirectory(prefix="jyi-account-worker-") as directory:
    fixture = Path(directory)
    ingress = worker(fixture, "Marketing", f'''(name = "Account", service = "Account"),
        (name = "ASSETS", service = "assets"), (name = "Dashboard", service = "Dashboard"), (name = "Api",service = "assets"),
        (name = "PARALLEL_ORACLE_KEY", text = "{key}")''')
    dashboard = worker(fixture, "Dashboard", "")
    sandbox = json.dumps(json.dumps({"token":"private-read","liteMonthly":"lt-month","liteAnnual":"lt-year",
                                     "fullMonthly":"fl-month","fullAnnual":"fl-year"}))
    (fixture/"polar.js").write_text("""export default { fetch(request) {
      const url = new URL(request.url);
      if (url.hostname !== 'sandbox-api.polar.sh' || request.method !== 'GET' ||
          request.headers.get('authorization') !== 'Bearer private-read') return new Response(null,{status:403});
      if (url.pathname.endsWith('/state')) return Response.json({active_subscriptions:[]});
      if (url.pathname==='/v1/subscriptions/') return Response.json({items:[],pagination:{max_page:1}});
      return new Response(null,{status:404});
    } }""")
    account = worker(fixture, "Account", f'''(name = "PARALLEL_AUTH_SECRET", text = "{signer}"),
        (name = "PARALLEL_UNSUBSCRIBE_SECRET", text = "{unsubscribe_signer}"),
        (name = "PARALLEL_POLAR_SANDBOX_READ", text = {sandbox}),
        (name = "DatabaseConnection", hyperdrive = (designator = "db", database = "postgres",
        user = {json.dumps(getpass.getuser())}, password = "fixture", scheme = "postgresql"))''', outbound="sandbox")
    config = fixture / "workers.capnp"
    config.write_text(f'''using Workerd = import "/workerd/workerd.capnp";
        const config :Workerd.Config = (services = [{ingress},{account},{dashboard},
        (name = "sandbox", worker = (compatibilityDate = "2026-09-08", globalOutbound = "deny",
          modules = [(name = "fixture.js", esModule = embed "polar.js")])) ,
        (name = "deny", network = (allow = [])),
        (name = "assets", disk = (path = {json.dumps(str(cloud / ".generated/site"))})),
        (name = "db", external = (address = "unix:{database_socket}", tcp = ()))],
        sockets = [(name = "http", address = "127.0.0.1:{port}", http = (), service = "Marketing")]);
    ''')
    with subprocess.Popen([str(workerd), "serve", str(config)], cwd=fixture) as server:
        try:
            wait_until_ready(server, port)
            auth = {"Authorization": "Bearer " + key, "X-Settings-Return-To": "//example.invalid"}
            for method in ("POST", "HEAD"):
                status, headers, _ = request(port, "/api/dashboard/viewer", method, auth)
                assert status == 405 and headers["allow"] == "GET"
            for hostname in ("junkyardindex.com", "www.junkyardindex.com", "junkyardindex.com."):
                for path, method in (("/api/contact", "POST"), ("/api/request-yard", "POST"),
                                     ("/api/forms/email", "GET")):
                    assert request(port, path, method, {**auth, "Host": hostname})[0] == 503, path
            for path in ("/contact", "/request-yard"):
                assert request(port, path)[0] == 401
                status, headers, document = request(port, path, headers=auth)
                assert status == 200 and headers["cache-control"] == "private, no-store", path
                expected = (edge / "apps/marketing/dist" / path.lstrip("/") / "index.html").read_bytes()
                assert document == expected, path
                head, _, body = request(port, path, "HEAD", auth)
                assert head == 200 and not body, path
            archive = os.getenv("ACCOUNT_PAGE_ORACLE")
            if archive:
                compare_pages(Path(archive), port, auth)
            env = {**os.environ, "ACCOUNT_FIXTURE_PORT": str(port),
                   "ACCOUNT_FIXTURE_SIGNER": signer, "ACCOUNT_FIXTURE_KEY": key}
            subprocess.run(["python3", "scripts/check-unsubscribe.py"], cwd=cloud, check=True,
                           env={**env, "UNSUBSCRIBE_FIXTURE_SIGNER": unsubscribe_signer})
            subprocess.run(["bun", "scripts/verify-account-session.ts"], cwd=cloud, check=True, env=env)
        finally:
            server.terminate()
            server.wait(timeout=10)
