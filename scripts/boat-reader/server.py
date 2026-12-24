"""Reads Cloudflare-challenged pages through one camoucat browser.

Runs on a Boat machine that sleeps between crawls. The caller sends the page
URL and a proxy with each request; neither the proxy nor a page is stored.

  GET  /health           -> {"ok": true}
  POST /read {url, landing, proxy, timeoutMs}
       -> {status, url, redirected, headers, body}

A yard is opened once by navigating to `landing`, which runs Cloudflare's
check. Its pages are then same-origin fetches from inside that page. A page
that is challenged again reopens the yard, then retries from a new proxy
address. The answer is returned as received, so a challenge that persists
reaches the caller as its HTTP 403.
"""

import asyncio
import hmac
import os
import re
import secrets
import time
from urllib.parse import unquote, urlsplit

from aiohttp import web
from camoucat.async_api import AsyncCamoucat

TOKEN = os.environ["READER_TOKEN"]
MAX_BODY_CHARS = 4 * 1024 * 1024
# The first navigation in a new browser often sticks and the next one clears.
OPEN_TRIES = 3
OPEN_TRY_SECONDS = 18
KEPT_HEADERS = (
    "content-type", "content-range", "cf-mitigated", "cf-cache-status", "cf-ray",
    "age", "date", "etag", "last-modified", "retry-after", "x-urg-check",
)

CHALLENGED = """() => document.readyState === 'loading' ||
  [...document.scripts].some((s) => s.textContent.includes('_cf_chl_opt'))"""

FETCH = """async ([url, timeoutMs, maxChars]) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const body = await r.text();
  return { status: r.status, url: r.url, redirected: r.redirected,
    headers: Object.fromEntries(r.headers), body: body.slice(0, maxChars + 1) };
}"""


class Blocked(Exception):
    """The yard's challenge did not clear."""


class Reader:
    def __init__(self):
        self.lock = asyncio.Lock()
        self.launcher = self.page = self.origin = self.proxy = None

    async def close(self):
        launcher, self.launcher, self.page, self.origin = self.launcher, None, None, None
        if launcher:
            try:
                await launcher.__aexit__(None, None, None)
            except Exception as error:
                print("browser close failed:", type(error).__name__, flush=True)

    async def launch(self, proxy):
        await self.close()
        parts = urlsplit(proxy)
        password = re.sub(r"_session-[A-Za-z0-9]+", "", unquote(parts.password or ""))
        launcher = AsyncCamoucat(
            headless=True, os="windows", geoip=True, i_know_what_im_doing=True,
            proxy={
                "server": f"{parts.scheme}://{parts.hostname}:{parts.port}",
                "username": unquote(parts.username or ""),
                "password": f"{password}_session-{secrets.token_hex(4)}",
            },
        )
        browser = await launcher.__aenter__()
        self.launcher, self.proxy = launcher, proxy
        self.page = await browser.new_page()

    async def open(self, origin, landing):
        started = time.monotonic()
        self.origin = None
        for _ in range(OPEN_TRIES):
            tried = time.monotonic()
            await self.page.goto(landing, wait_until="domcontentloaded", timeout=30_000)
            while time.monotonic() - tried < OPEN_TRY_SECONDS:
                try:
                    if not await self.page.evaluate(CHALLENGED):
                        self.origin = origin
                        print(f"opened {origin} in {time.monotonic() - started:.1f}s", flush=True)
                        return
                except Exception:
                    pass  # The page is navigating out of the challenge.
                await asyncio.sleep(0.5)
        raise Blocked(origin)

    async def read(self, url, landing, proxy, timeout_ms):
        origin = "{0.scheme}://{0.netloc}".format(urlsplit(url))
        result = None
        for attempt in range(3):
            try:
                if self.page is None or self.proxy != proxy or attempt == 2:
                    await self.launch(proxy)
                if self.origin != origin or attempt > 0:
                    await self.open(origin, landing)
                result = await self.page.evaluate(FETCH, [url, timeout_ms, MAX_BODY_CHARS])
                if result["headers"].get("cf-mitigated") is None:
                    return result
            except Blocked:
                result = {"status": 403, "url": url, "redirected": False,
                          "headers": {"cf-mitigated": "challenge"}, "body": ""}
            except Exception as error:
                # Playwright messages can name the proxy, so only the type is kept.
                print(f"read failed on {origin}: {type(error).__name__}", flush=True)
                self.origin = None
                if attempt == 2:
                    raise
        return result


reader = Reader()


@web.middleware
async def authorize(request, handler):
    if not hmac.compare_digest(request.headers.get("x-reader-token", ""), TOKEN):
        return web.json_response({"error": "unauthorized"}, status=401)
    return await handler(request)


async def health(_request):
    return web.json_response({"ok": True})


async def read(request):
    body = await request.json()
    url, landing, proxy = body["url"], body["landing"], body["proxy"]
    if urlsplit(url).scheme != "https" or urlsplit(url).netloc != urlsplit(landing).netloc:
        return web.json_response({"error": "url and landing must share an https origin"}, status=400)
    async with reader.lock:
        try:
            result = await reader.read(url, landing, proxy, int(body.get("timeoutMs", 40_000)))
        except Exception as error:
            await reader.close()
            return web.json_response({"error": type(error).__name__}, status=502)
    result["headers"] = {k: v for k, v in result["headers"].items() if k in KEPT_HEADERS}
    return web.json_response(result)


app = web.Application(middlewares=[authorize])
app.add_routes([web.get("/health", health), web.post("/read", read)])
app.on_cleanup.append(lambda _app: reader.close())

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=8377, print=None, access_log=None)
