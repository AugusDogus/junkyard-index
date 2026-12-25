"""Reads Cloudflare-challenged pages through one camoucat browser.

Runs on a Boat machine that sleeps between crawls. The caller sends the page
URL and a proxy with each request; neither the proxy nor a page is stored.

  GET  /health           -> {"ok": true}
  POST /read {url, landing, proxy, timeoutMs, pacingMs}
       -> {status, url, redirected, headers, body}

A yard is opened once by navigating to `landing`, which runs Cloudflare's
check. Its pages are then same-origin fetches from inside that page. Up to
MAX_YARDS yards stay open, one browser page each, and are read side by side;
requests to one yard run one at a time. A page that is challenged again reopens
its yard, then retries from a new proxy address, which restarts the browser once
the other yards' current reads end; they reopen on their next read. The answer
is returned as received, so a challenge that persists reaches the caller as its
HTTP 403.

The caller gives up after `timeoutMs`. A read ends just after that, whatever it
is waiting for, so a page that never answers cannot keep the browser from the
other yards. The next read of that yard still waits `pacingMs` from the end of
the abandoned one, which the caller could not see.
"""

import asyncio
import hmac
import os
import re
import secrets
import time
from contextlib import asynccontextmanager
from urllib.parse import unquote, urlsplit

from aiohttp import web

# Boat can empty ~/.cache when it restores the machine after a longer sleep,
# and the next read then downloaded the 1.3 GB browser again. setup.sh installs it here instead. This
# must be set before camoucat is imported.
os.environ["XDG_CACHE_HOME"] = os.path.expanduser("~/reader/cache")

from camoucat.async_api import AsyncCamoucat  # noqa: E402

TOKEN = os.environ["READER_TOKEN"]
MAX_BODY_CHARS = 4 * 1024 * 1024
OPEN_TRIES = 4
RELOADS = 3
# How a read ends when its page reloads.
RELOADED = ("context was destroyed", "NetworkError")
RELOAD_REST_SECONDS = 2
OPEN_TRY_SECONDS = 18
# One open yard used about 1.5 GB of the machine's 4 GB, browser included. Keep
# in step with URGIIS_ACTIVE_TENANTS in src/server/ingestion/urgiis-tenant.ts.
MAX_YARDS = 3
READ_GRACE_SECONDS = 5
CLOSE_SECONDS = 10
KEPT_HEADERS = (
    "content-type", "content-range", "cf-mitigated", "cf-cache-status", "cf-ray",
    "age", "date", "etag", "last-modified", "retry-after", "x-urg-check",
)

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
        self.launcher = self.browser = self.proxy = None
        self.pages = {}  # Open yards by origin, least recently used first.
        self.locks = {}  # One per origin.
        self.granted = {}  # Each origin's last cf_clearance cookie.
        self.ended = {}  # When each origin's last read ended.
        self.slots = asyncio.Semaphore(MAX_YARDS)
        self.busy = set()  # Origins being read, at most MAX_YARDS.
        # Yards share the browser; a relaunch waits for it alone.
        self.browser_use = asyncio.Condition()
        self.users = 0
        self.launching = False

    @asynccontextmanager
    async def using_browser(self):
        async with self.browser_use:
            await self.browser_use.wait_for(lambda: not self.launching)
            self.users += 1
        try:
            yield self.browser
        finally:
            async with self.browser_use:
                self.users -= 1
                self.browser_use.notify_all()

    async def close(self):
        launcher, self.launcher, self.browser = self.launcher, None, None
        self.pages.clear()
        if launcher:
            try:
                await asyncio.wait_for(launcher.__aexit__(None, None, None), CLOSE_SECONDS)
            except Exception as error:
                print("browser close failed:", type(error).__name__, flush=True)

    async def launch(self, proxy, stale):
        """Replaces the browser, unless another yard already replaced `stale`."""
        async with self.browser_use:
            await self.browser_use.wait_for(lambda: not self.launching)
            if self.browser is not None and self.browser is not stale and self.proxy == proxy:
                return
            self.launching = True
            try:
                await self.browser_use.wait_for(lambda: self.users == 0)
            except BaseException:
                self.launching = False
                self.browser_use.notify_all()
                raise
        try:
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
            self.launcher = launcher  # Before it starts, so close() ends a cut-off start.
            self.browser = await launcher.__aenter__()
            self.proxy = proxy
        finally:
            async with self.browser_use:
                self.launching = False
                self.browser_use.notify_all()

    async def drop(self, origin):
        page = self.pages.pop(origin, None)
        if page:
            try:
                await asyncio.wait_for(page.close(), CLOSE_SECONDS)
            except Exception as error:
                print(f"page close failed on {origin}: {type(error).__name__}", flush=True)

    async def open(self, browser, origin, landing):
        started = time.monotonic()
        await self.drop(origin)
        # At most MAX_YARDS - 1 other yards are busy, so an idle one can close.
        while len(self.pages) >= MAX_YARDS:
            await self.drop(next(o for o in self.pages if o not in self.busy))
        self.pages[origin] = None  # Holds the place while the page opens.
        page = await browser.new_page()
        self.pages[origin] = page
        for _ in range(OPEN_TRIES):
            tried = time.monotonic()
            response = await page.goto(landing, wait_until="domcontentloaded", timeout=30_000)
            if response and "cf-mitigated" not in response.headers:
                print(f"opened {origin} in {time.monotonic() - started:.1f}s", flush=True)
                return
            # Cloudflare grants its cookie well before the challenge page moves on,
            # and that late move would end a read. So load the page again once the
            # cookie arrives, and read only from a page that was not challenged.
            while time.monotonic() - tried < OPEN_TRY_SECONDS:
                cookies = await page.context.cookies(landing)
                granted = next((c["value"] for c in cookies if c["name"] == "cf_clearance"), None)
                if granted and granted != self.granted.get(origin):
                    self.granted[origin] = granted
                    break
                await asyncio.sleep(0.5)
        raise Blocked(origin)

    async def read(self, url, landing, proxy, timeout_ms, pacing_ms):
        return await asyncio.wait_for(
            self.paced(url, landing, proxy, timeout_ms, pacing_ms),
            timeout_ms / 1000 + READ_GRACE_SECONDS,
        )

    async def paced(self, url, landing, proxy, timeout_ms, pacing_ms):
        origin = "{0.scheme}://{0.netloc}".format(urlsplit(url))
        async with self.locks.setdefault(origin, asyncio.Lock()), self.slots:
            self.busy.add(origin)
            try:
                rest = self.ended.get(origin, 0) + pacing_ms / 1000 - time.monotonic()
                if rest > 0:
                    await asyncio.sleep(rest)
                return await self.attempt(origin, url, landing, proxy, timeout_ms)
            except BaseException:
                await self.drop(origin)
                raise
            finally:
                self.ended[origin] = time.monotonic()
                self.busy.discard(origin)

    async def fetch(self, page, url, timeout_ms):
        """Some sites reload themselves just after opening (Ace Iowa, twice),
        which ends a read. Those reads are repeated on the same page."""
        for reload in range(RELOADS + 1):
            try:
                return await page.evaluate(FETCH, [url, timeout_ms, MAX_BODY_CHARS])
            except Exception as error:
                if reload == RELOADS or not any(m in str(error) for m in RELOADED):
                    raise
                await page.wait_for_load_state("domcontentloaded", timeout=30_000)
                await asyncio.sleep(RELOAD_REST_SECONDS)

    async def attempt(self, origin, url, landing, proxy, timeout_ms):
        result = used = None
        for attempt in range(3):
            try:
                if self.browser is None or self.proxy != proxy or attempt == 2:
                    await self.launch(proxy, used)
                async with self.using_browser() as used:
                    if self.pages.get(origin) is None or attempt > 0:
                        await self.open(used, origin, landing)
                    self.pages[origin] = page = self.pages.pop(origin)
                    result = await self.fetch(page, url, timeout_ms)
                if result["headers"].get("cf-mitigated") is None:
                    return result
            except Blocked:
                await self.drop(origin)
                result = {"status": 403, "url": url, "redirected": False,
                          "headers": {"cf-mitigated": "challenge"}, "body": ""}
            except Exception as error:
                # Playwright messages can name the proxy, so only the type is kept.
                print(f"read failed on {origin}: {type(error).__name__}", flush=True)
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
    try:
        result = await reader.read(
            url, landing, proxy,
            int(body.get("timeoutMs", 40_000)), int(body.get("pacingMs", 3_500)))
    except Exception as error:
        return web.json_response({"error": type(error).__name__}, status=502)
    result["headers"] = {k: v for k, v in result["headers"].items() if k in KEPT_HEADERS}
    return web.json_response(result)


app = web.Application(middlewares=[authorize])
app.add_routes([web.get("/health", health), web.post("/read", read)])
app.on_cleanup.append(lambda _app: reader.close())

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=8377, print=None, access_log=None)
