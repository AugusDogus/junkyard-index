import { expect, test } from "bun:test";
import path from "node:path";
import { z } from "zod";
import { boatReader, BoatReaderConfig, BoatReaderError } from "./boat-reader";

const config: BoatReaderConfig = {
  apiKey: "boat-key",
  sandboxId: "bx_test2345",
  token: "service-token",
  proxyUrl: "http://user:pass@proxy.test:1000",
};
const HOST = "https://reader-8377.on.boat.dev?_token=port-token";

/** Boat's API and the service, with the states the machine reports in turn. */
function boat(options: { states: string[]; serviceUp?: boolean }) {
  const calls: { method: string; url: URL; body: unknown; headers: Headers }[] =
    [];
  let up = options.serviceUp ?? false;
  const states = [...options.states];
  return {
    calls,
    names: () =>
      calls.map(
        ({ method, url }) => `${method} ${url.pathname.split("/").pop()}`,
      ),
    fetch: async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const method = init.method ?? "GET";
      calls.push({
        method,
        url,
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
        headers: new Headers(init.headers),
      });
      if (url.searchParams.has("_token"))
        return new Response(null, {
          status: 302,
          headers: { location: "/", "set-cookie": "_port_auth=access; Path=/" },
        });
      if (url.pathname === "/health")
        return new Response(null, { status: up ? 200 : 502 });
      if (url.pathname === "/read")
        return Response.json({
          status: 200,
          url: "https://yard.test/parts/FORD",
          redirected: false,
          headers: { "content-type": "text/html; charset=UTF-8" },
          body: "<html>é</html>",
        });
      if (url.pathname.endsWith("/host")) return Response.json({ url: HOST });
      if (url.pathname.endsWith("/commands")) up = true;
      const state = states.length > 1 ? states.shift() : states[0];
      return Response.json({ sandbox: { state } });
    },
  };
}
const sleep = async () => {};
const read = (reader: ReturnType<typeof boatReader>) =>
  reader.read(
    "https://yard.test/parts/FORD",
    "https://yard.test/parts/makes/",
    {
      signal: AbortSignal.timeout(1_000),
      timeoutMs: 40_000,
      pacingMs: 3_500,
    },
  );

test("a sleeping machine is resumed with an auto-stop, the service started once, and pages read", async () => {
  const server = boat({
    states: ["archived", "provisioning", "provisioning", "ready"],
  });
  const reader = boatReader(config, { fetch: server.fetch, sleep });
  await Promise.all([reader.ready(), reader.ready()]);

  const resume = server.calls.find(({ url }) =>
    url.pathname.endsWith("/resume"),
  );
  expect(resume?.body).toEqual({ ttlSeconds: 1200 });
  const starts = server.calls.filter(({ url }) =>
    url.pathname.endsWith("/commands"),
  );
  expect(starts).toHaveLength(1);
  expect(starts[0]?.body).toMatchObject({
    detached: true,
    env: { READER_TOKEN: "service-token" },
  });
  expect(JSON.stringify(starts[0]?.body)).not.toContain("proxy.test");

  const page = await read(reader);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toBe("text/html; charset=UTF-8");
  expect(await new Response(page.body).text()).toBe("<html>é</html>");
  const sent = server.calls.at(-1);
  expect(sent?.url.href).toBe("https://reader-8377.on.boat.dev/read");
  expect(sent?.body).toMatchObject({ timeoutMs: 40_000, pacingMs: 3_500 });
  expect(sent?.headers.get("cookie")).toBe("_port_auth=access");
  expect(sent?.headers.get("x-reader-token")).toBe("service-token");
  expect(sent?.headers.get("authorization")).toBeNull();
});

test("a running machine only has its auto-stop moved", async () => {
  const server = boat({ states: ["ready"], serviceUp: true });
  await boatReader(config, { fetch: server.fetch, sleep }).ready();
  expect(server.names()).toEqual([
    "GET bx_test2345",
    "PATCH bx_test2345",
    "POST host",
    "GET ",
    "GET health",
  ]);
});

test("a machine that never wakes fails with its state, and the next call tries again", async () => {
  const server = boat({ states: ["failed"] });
  const reader = boatReader(config, { fetch: server.fetch, sleep });
  await expect(reader.ready()).rejects.toThrow("the machine is still failed");
  const before = server.calls.length;
  await expect(reader.ready()).rejects.toThrow("still failed");
  expect(server.calls.length).toBeGreaterThan(before);
});

test("the reader is configured only when every value is set", () => {
  const env = {
    BOAT_API_KEY: "boat-key",
    BOAT_READER_SANDBOX_ID: "bx_test2345",
    BOAT_READER_TOKEN: "service-token",
    INGESTION_PROXY_URL: "http://user:pass@proxy.test:1000",
  };
  expect(BoatReaderConfig.fromEnv(env)).toEqual(config);
  for (const key of Object.keys(env))
    expect(BoatReaderConfig.fromEnv({ ...env, [key]: undefined })).toBeNull();
});

test("a /read HTTP 502 or 504 throws BoatReaderError with structured operation, status, and reason", async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly status: number;
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly expectedReason: "timeout" | "browser";
  }> = [
    {
      name: "502 with X-Boat-Error-Kind: timeout",
      status: 502,
      headers: { "x-boat-error-kind": "timeout" },
      body: JSON.stringify({ error: "TimeoutError", reason: "timeout" }),
      expectedReason: "timeout",
    },
    {
      name: "502 with X-Boat-Error-Kind: browser",
      status: 502,
      headers: { "x-boat-error-kind": "browser" },
      body: JSON.stringify({ error: "TargetClosedError", reason: "browser" }),
      expectedReason: "browser",
    },
    {
      name: "pre-deploy 502 TimeoutError JSON without header",
      status: 502,
      headers: {},
      body: JSON.stringify({ error: "TimeoutError" }),
      expectedReason: "timeout",
    },
    {
      name: "generic 502 non-JSON gateway error",
      status: 502,
      headers: {},
      body: "<html>Bad Gateway</html>",
      expectedReason: "browser",
    },
    {
      name: "504 gateway timeout",
      status: 504,
      headers: {},
      body: "Gateway Timeout",
      expectedReason: "timeout",
    },
  ];
  for (const scenario of cases) {
    const server = boat({ states: ["ready"], serviceUp: true });
    const reader = boatReader(config, {
      sleep,
      fetch: async (input, init) => {
        if (new URL(input).pathname === "/read")
          return new Response(scenario.body, {
            status: scenario.status,
            headers: scenario.headers,
          });
        return server.fetch(input, init);
      },
    });
    let caught: unknown;
    try {
      await read(reader);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BoatReaderError);
    if (caught instanceof BoatReaderError) {
      expect(caught.operation).toBe("read");
      expect(caught.status).toBe(scenario.status);
      expect(caught.reason).toBe(scenario.expectedReason);
      expect(caught.message).toContain(`HTTP ${scenario.status}`);
    }
  }
});

const ServerSimSummarySchema = z.object({
  hasRouteHelper: z.boolean(),
  openGotoTimeoutMs: z.number(),
  openWaitSeconds: z.number(),
  openDeadlineSeconds: z.number(),
  routeCalls: z.number(),
  slowClearsOk: z.boolean(),
  slowNonChallengeOk: z.boolean(),
  persistentAll403Under95s: z.boolean(),
  neighbourBoundedOk: z.boolean(),
  timeoutHeader: z.string(),
  timeoutReason: z.string(),
  browserHeader: z.string(),
  browserReason: z.string(),
  challengeHeader: z.string(),
});

test("scripts/boat-reader/server.py handles slow clears, slow non-challenge loads, persistent challenges under 95s, bounded relaunch wait, and structured error headers", () => {
  const serverPath = path.resolve(
    import.meta.dir,
    "../../../scripts/boat-reader/server.py",
  );
  const script = `
import asyncio, contextlib, importlib.util, io, json, os, sys, types

os.environ["READER_TOKEN"] = "test-token"

def make_json_response(data, status=200, headers=None):
    return {"data": data, "status": status, "headers": headers or {}}

aiohttp_mod = types.ModuleType("aiohttp")
web_mod = types.SimpleNamespace(
    middleware=lambda fn: fn,
    json_response=make_json_response,
    get=lambda p, h: (p, h),
    post=lambda p, h: (p, h),
    Application=lambda middlewares=None: types.SimpleNamespace(
        add_routes=lambda r: None,
        on_cleanup=[],
    ),
    run_app=lambda *a, **k: None,
)
aiohttp_mod.web = web_mod
sys.modules["aiohttp"] = aiohttp_mod

camoucat_mod = types.ModuleType("camoucat")
camoucat_async = types.ModuleType("camoucat.async_api")
camoucat_async.AsyncCamoucat = object
sys.modules["camoucat"] = camoucat_mod
sys.modules["camoucat.async_api"] = camoucat_async

class VirtualLoop(asyncio.SelectorEventLoop):
    now = 0.0
    def __init__(self):
        super().__init__()
        real = self._selector.select
        def select(timeout=None):
            if timeout:
                self.now += timeout
            return real(0)
        self._selector.select = select
    def time(self):
        return self.now

def load_mod():
    spec = importlib.util.spec_from_file_location("boat_server", sys.argv[1])
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

route_calls = 0

def run_scenario(solve, goto_s, launch_s, yards=1, fetch_s=1.0, close_s=2.0, y0_unchallenged=False, y1_delay=0.0):
    global route_calls
    mod = load_mod()
    loop = VirtualLoop()
    asyncio.set_event_loop(loop)
    mod.time = types.SimpleNamespace(monotonic=loop.time)
    launches = []

    class Ctx:
        def __init__(self):
            self.cookie = None
            self.start = None
        async def route(self, *_):
            global route_calls
            route_calls += 1
        def settle(self):
            if solve is not None and self.start is not None and self.cookie is None and loop.time() - self.start >= solve:
                self.cookie = f"c{id(self)}{loop.time()}"
        async def cookies(self, _):
            self.settle()
            return [{"name": "cf_clearance", "value": self.cookie}] if self.cookie else []

    class Page:
        def __init__(self):
            self.context = Ctx()
        async def goto(self, url, wait_until=None, timeout=None):
            if y0_unchallenged and "y0" in url:
                await asyncio.sleep(goto_s)
                return types.SimpleNamespace(headers={})
            if goto_s * 1000 > timeout:
                await asyncio.sleep(timeout / 1000)
                raise TimeoutError("goto timeout")
            self.context.settle()
            await asyncio.sleep(goto_s)
            if solve == 0 or self.context.cookie:
                return types.SimpleNamespace(headers={})
            self.context.start = loop.time()
            return types.SimpleNamespace(headers={"cf-mitigated": "challenge"})
        async def evaluate(self, *_):
            await asyncio.sleep(fetch_s)
            return {"status": 200, "headers": {}, "url": "", "redirected": False, "body": ""}
        async def close(self):
            await asyncio.sleep(0.2)

    class Browser:
        async def new_page(self):
            await asyncio.sleep(0.5)
            return Page()

    class Launcher:
        def __init__(self, **k):
            pass
        async def __aenter__(self):
            await asyncio.sleep(launch_s)
            launches.append(loop.time())
            return Browser()
        async def __aexit__(self, *_):
            await asyncio.sleep(close_s)

    mod.AsyncCamoucat = Launcher
    rd = mod.Reader()

    async def one(i):
        if i == 1 and y1_delay:
            await asyncio.sleep(y1_delay)
        origin = f"https://y{i}.example"
        t0 = loop.time()
        try:
            r = await rd.read(origin + "/", origin + "/m", "http://u:p@h:1", 120_000, 0)
            return (r["status"], loop.time() - t0)
        except Exception as exc:
            return (f"502:{type(exc).__name__}", loop.time() - t0)

    async def main():
        return await asyncio.gather(*(one(i) for i in range(yards)))

    with contextlib.redirect_stdout(io.StringIO()):
        outcomes = loop.run_until_complete(main())
    return outcomes, len(launches)

base_mod = load_mod()

# 1. Slow-clearing challenges (2s and 4s goto, 11s..17s clearance) must succeed with HTTP 200 and 1 launch.
slow_clears_ok = True
for g in (2, 4):
    for s in (6, 11, 13, 17):
        outcomes, launches = run_scenario(s, g, 8, yards=1)
        if outcomes[0][0] != 200 or launches != 1:
            slow_clears_ok = False

# 2. Slow non-challenge landing pages (16s and 25s) must succeed with HTTP 200.
slow_non_challenge_ok = True
for g in (16, 25):
    outcomes, launches = run_scenario(0, g, 8, yards=1)
    if outcomes[0][0] != 200 or launches != 1:
        slow_non_challenge_ok = False

# 3. Persistent challenges (fast and slow, 1 to 3 yards) must return clean HTTP 403 under 95s.
persistent_ok = True
for g, l, y in ((2, 8, 1), (14, 15, 1), (2, 8, 2), (14, 15, 3)):
    outcomes, _ = run_scenario(None, g, l, yards=y)
    for status, elapsed in outcomes:
        if status != 403 or elapsed >= 95:
            persistent_ok = False

# 4. Busy neighbour fetch (100s / 200s): challenged yard skips relaunch instead of hanging until 125s.
nb100, _ = run_scenario(None, 2, 8, yards=2, fetch_s=100, y0_unchallenged=True, y1_delay=12)
nb200, _ = run_scenario(None, 2, 8, yards=2, fetch_s=200, y0_unchallenged=True, y1_delay=12)
neighbour_bounded_ok = (
    nb100[0][0] == 200
    and nb100[1][0] == 403
    and nb100[1][1] < 95
    and nb200[1][0] == 403
    and nb200[1][1] < 95
)

# 5. HTTP /read handler structured X-Boat-Error-Kind header and JSON reason.
async def check_http_read():
    req = types.SimpleNamespace(
        json=lambda: asyncio.sleep(0, result={
            "url": "https://yard.example/",
            "landing": "https://yard.example/makes/",
            "proxy": "http://u:p@h:1",
            "timeoutMs": 120_000,
            "pacingMs": 0,
        })
    )
    async def raise_timeout(*_a):
        raise asyncio.TimeoutError("timed out")
    base_mod.reader.read = raise_timeout
    res_timeout = await base_mod.read(req)

    async def raise_browser(*_a):
        raise RuntimeError("Target page, context or browser has been closed")
    base_mod.reader.read = raise_browser
    res_browser = await base_mod.read(req)

    async def return_challenge(*_a):
        return {
            "status": 403,
            "url": "https://yard.example/",
            "redirected": False,
            "headers": {"cf-mitigated": "challenge"},
            "body": "",
        }
    base_mod.reader.read = return_challenge
    res_challenge = await base_mod.read(req)
    return res_timeout, res_browser, res_challenge

res_timeout, res_browser, res_challenge = asyncio.run(check_http_read())

print(json.dumps({
    "hasRouteHelper": hasattr(base_mod, "should_block_request") or hasattr(base_mod, "route_request"),
    "openGotoTimeoutMs": base_mod.OPEN_GOTO_TIMEOUT_MS,
    "openWaitSeconds": base_mod.OPEN_WAIT_SECONDS,
    "openDeadlineSeconds": base_mod.OPEN_DEADLINE_SECONDS,
    "routeCalls": route_calls,
    "slowClearsOk": slow_clears_ok,
    "slowNonChallengeOk": slow_non_challenge_ok,
    "persistentAll403Under95s": persistent_ok,
    "neighbourBoundedOk": neighbour_bounded_ok,
    "timeoutHeader": res_timeout["headers"].get("X-Boat-Error-Kind", ""),
    "timeoutReason": res_timeout["data"].get("reason", ""),
    "browserHeader": res_browser["headers"].get("X-Boat-Error-Kind", ""),
    "browserReason": res_browser["data"].get("reason", ""),
    "challengeHeader": res_challenge["headers"].get("X-Boat-Error-Kind", ""),
}))
`;
  const proc = Bun.spawnSync(["python3", "-B", "-c", script, serverPath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
  const summary = ServerSimSummarySchema.parse(
    JSON.parse(proc.stdout.toString().trim()),
  );
  expect(summary).toEqual({
    hasRouteHelper: false,
    openGotoTimeoutMs: 30_000,
    openWaitSeconds: 20,
    openDeadlineSeconds: 95,
    routeCalls: 0,
    slowClearsOk: true,
    slowNonChallengeOk: true,
    persistentAll403Under95s: true,
    neighbourBoundedOk: true,
    timeoutHeader: "timeout",
    timeoutReason: "timeout",
    browserHeader: "browser",
    browserReason: "browser",
    challengeHeader: "challenge",
  });
});
