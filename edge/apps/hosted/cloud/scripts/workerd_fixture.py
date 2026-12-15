"""Run compiled Alchemy Worker bundles through a loopback-only test listener."""

import http.client
import shutil
import subprocess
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


def request(port, path, method="GET", headers=None, body=None):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        client.request(method, path, headers=headers or {}, body=body)
        response = client.getresponse()
        return response.status, {k.lower(): v for k, v in response.getheaders()}, response.read()
    finally:
        client.close()


def wait_until_ready(server, port, path="/api/dashboard/viewer"):
    for _ in range(100):
        if server.poll() is not None:
            raise RuntimeError("Account Worker startup failed.")
        try:
            status, _, _ = request(port, path)
        except ConnectionError:
            time.sleep(0.05)
            continue
        assert status == 401, "The private viewer must require the stage credential."
        return
    raise RuntimeError("The private loopback listener did not become ready.")
