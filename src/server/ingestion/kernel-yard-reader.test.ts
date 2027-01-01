import { expect, test } from "bun:test";
import {
  BackupYardBrowserError,
  tinyfishBackup,
  type OpenBackupYardBrowser,
} from "./backup-yard-browser";
import { KernelUsage } from "./kernel-usage";
import { KernelUsageStoreContext } from "./kernel-usage-store";
import { ProviderCapacityDeferred } from "./provider-chunk-clock";
import {
  kernelYardReader,
  KernelYardReaderError,
  KernelYardState,
  YardReaderDeferred,
  YardReaderStopped,
} from "./kernel-yard-reader";
import { releaseUrgiisChallengeReaderIfDone } from "./urgiis-run";

const PAGE = {
  status: 200,
  url: "https://yard.test/parts/FORD",
  redirected: false,
  headers: { "content-type": "text/html; charset=UTF-8" },
  body: "<html>é</html>",
};
const CHALLENGED = {
  ...PAGE,
  status: 403,
  headers: { "cf-mitigated": "challenge" },
  body: "",
};
const OPEN = { status: 200, challenged: false };
const STUCK = { status: 403, challenged: true };
const GONE = "gone";
const DAY = Date.UTC(2026, 11, 31, 4);

/** Kernel's API, answering each execution with the next of `results`. */
function kernel(results: unknown[]) {
  const calls: { name: string; body: Record<string, unknown> }[] = [];
  const answers = [...results];
  let browsers = 0;
  return {
    calls,
    names: () => calls.map(({ name }) => name),
    created: () => browsers,
    fetch: async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      const body: unknown =
        typeof init.body === "string" ? JSON.parse(init.body) : {};
      const name =
        init.method === "DELETE"
          ? `delete ${path.split("/")[2]}`
          : path === "/browsers"
            ? "create"
            : `run ${path.split("/")[2]}`;
      calls.push({
        name,
        body: Object.fromEntries(Object.entries(Object(body))),
      });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (path === "/browsers")
        return Response.json({
          session_id: `b${++browsers}`,
          cdp_ws_url: "wss://kernel.test/",
        });
      const answer = answers.shift();
      if (answer === GONE)
        return new Response("no such browser at 10.0.0.1", { status: 404 });
      return Response.json({ success: true, result: answer });
    },
  };
}

/** Chunks of one container: they share its browser, ledger and clock. */
function container(
  server: ReturnType<typeof kernel>,
  options: {
    state?: KernelYardState;
    ledger?: ReturnType<typeof KernelUsageStoreContext.inMemory>;
    spent?: () => string | null;
    backup?: OpenBackupYardBrowser;
  } = {},
) {
  const clock = { now: DAY };
  const slept: number[] = [];
  const lines: string[] = [];
  const ledger = options.ledger ?? KernelUsageStoreContext.inMemory();
  const state = options.state ?? KernelYardState.create();
  return {
    clock,
    slept,
    lines,
    ledger,
    chunk: () =>
      kernelYardReader(
        {
          apiKey: "secret-key",
          ledger,
          spent: async () => options.spent?.() ?? null,
          backup: options.backup,
        },
        {
          state,
          fetch: server.fetch,
          now: () => clock.now,
          sleep: async (ms) => {
            slept.push(ms);
            clock.now += ms;
          },
          log: (line) => lines.push(line),
        },
      ),
  };
}
const read = (
  reader: ReturnType<typeof kernelYardReader>,
  host = "yard.test",
) =>
  reader.read(`https://${host}/parts/FORD`, `https://${host}/parts/makes/`, {
    signal: AbortSignal.timeout(1_000),
    timeoutMs: 40_000,
    pacingMs: 3_500,
  });

test("a yard is opened once, and its pages are read at its pace across chunks", async () => {
  const server = kernel([OPEN, PAGE, PAGE]);
  const { chunk, slept } = container(server);
  const first = chunk();
  const page = await read(first);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toBe("text/html; charset=UTF-8");
  expect(await new Response(page.body).text()).toBe("<html>é</html>");
  await first.settle();
  await read(chunk());
  expect(slept).toEqual([3_500]);
  expect(server.names()).toEqual(["create", "run b1", "run b1", "run b1"]);
  // Kernel's own identity: no user agent is set.
  expect(server.calls[0]?.body).toEqual({
    fingerprint: { os: "macos" },
    challenge_handling: { enabled: true },
    proxy: { mode: "auto" },
    headless: false,
    timeout_seconds: 120,
  });
});

test("yards share one browser, each in its own tab, one page at a time", async () => {
  const server = kernel([OPEN, PAGE, OPEN, PAGE, PAGE]);
  const reader = container(server).chunk();
  await Promise.all([
    read(reader),
    read(reader, "www.other.test"),
    read(reader),
  ]);
  expect(server.created()).toBe(1);
  const tabs = server.calls.flatMap(({ body }) => body.executor ?? []);
  expect(tabs.filter((tab) => tab === "yard-test")).toHaveLength(3);
  expect(tabs.filter((tab) => tab === "www-other-test")).toHaveLength(2);
});

test("concurrent opens serialize per browser and a retired bad browser does not spend other yards' daily replacement", async () => {
  let activeOpens = 0;
  let maxActiveOpens = 0;
  let browsers = 0;
  const openCallsByBrowser = new Map<string, string[]>();
  const badBrowsers = new Set(["b1", "b3"]);
  const fetch = async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/browsers") {
      return Response.json({
        session_id: `b${++browsers}`,
        cdp_ws_url: "wss://kernel.test/",
      });
    }
    const browserId = path.split("/")[2] ?? "";
    const body: unknown = JSON.parse(String(init.body));
    const code = String(Object(body).code);
    const tab = String(Object(body).executor);
    if (code.includes("page.goto(")) {
      activeOpens++;
      maxActiveOpens = Math.max(maxActiveOpens, activeOpens);
      const list = openCallsByBrowser.get(browserId) ?? [];
      list.push(tab);
      openCallsByBrowser.set(browserId, list);
      await Promise.resolve();
      activeOpens--;
      return Response.json({
        success: true,
        result: badBrowsers.has(browserId) ? STUCK : OPEN,
      });
    }
    return Response.json({ success: true, result: PAGE });
  };
  const ledger = KernelUsageStoreContext.inMemory();
  const state1 = KernelYardState.create();
  const reader1 = kernelYardReader(
    { apiKey: "secret-key", ledger, spent: async () => null },
    {
      state: state1,
      fetch,
      now: () => DAY,
      sleep: async () => {},
      log: () => {},
    },
  );
  // Pass 1: b1 fails open before opening any yard; it spends a daily bad-boot
  // replacement (not www.rstroud.com's per-host replacement), while the other
  // two yards move cleanly to b2.
  const pass1 = await Promise.all([
    read(reader1, "www.rstroud.com"),
    read(reader1, "www.juniorsinnautoparts.com"),
    read(reader1, "unitedautorecyclers.com"),
  ]);
  expect(pass1.every((p) => p.status === 200)).toBe(true);
  expect(maxActiveOpens).toBe(1);
  expect(openCallsByBrowser.get("b1")).toEqual(["www-rstroud-com"]);
  expect(browsers).toBe(2);
  await reader1.settle();
  await reader1.release();
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:replaced:")),
  ).toEqual([]);
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:bad-boot:2026-12-31:")),
  ).toHaveLength(1);

  // Pass 2: a fresh container opens b3 which is also bad, with the SAME yard
  // (www.rstroud.com) first again; it recovers cleanly on b4 without writing
  // kernel-yards:stopped:www.rstroud.com.
  const state2 = KernelYardState.create();
  const reader2 = kernelYardReader(
    { apiKey: "secret-key", ledger, spent: async () => null },
    {
      state: state2,
      fetch,
      now: () => DAY + 10 * 60_000,
      sleep: async () => {},
      log: () => {},
    },
  );
  const pass2 = await Promise.all([
    read(reader2, "www.rstroud.com"),
    read(reader2, "www.juniorsinnautoparts.com"),
    read(reader2, "unitedautorecyclers.com"),
  ]);
  expect(pass2.every((p) => p.status === 200)).toBe(true);
  expect(browsers).toBe(4);
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:bad-boot:2026-12-31:")),
  ).toHaveLength(2);
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:stopped:")),
  ).toEqual([]);
  await reader2.settle();
  await reader2.release();
});

test("bad-boot cap bounds fresh-browser replacements per UTC day and genuine per-host failures still stop cleanly", async () => {
  const ledger = KernelUsageStoreContext.inMemory();
  // Three separate passes each hit a bad fresh browser and recover on the next.
  for (let pass = 0; pass < 3; pass++) {
    const server = kernel([STUCK, OPEN, PAGE]);
    const reader = container(server, { ledger }).chunk();
    expect((await read(reader, "same-first.test")).status).toBe(200);
    await reader.settle();
    await reader.release();
  }
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:bad-boot:2026-12-31:")),
  ).toHaveLength(3);
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:replaced:")),
  ).toEqual([]);

  // A 4th bad fresh browser on the same UTC day falls through to the host's
  // one per-host replacement, retiring the dead browser and recovering.
  const fourth = kernel([STUCK, OPEN, PAGE]);
  const fourthReader = container(fourth, { ledger }).chunk();
  expect((await read(fourthReader, "same-first.test")).status).toBe(200);
  await fourthReader.settle();
  await fourthReader.release();
  expect(fourth.created()).toBe(2);
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) =>
        id.startsWith("kernel-yards:replaced:same-first.test:"),
      ),
  ).toHaveLength(1);

  // A 5th bad fresh browser on the same UTC day has spent both the daily
  // bad-boot cap and the host's per-host replacement, so it stops cleanly.
  const fifth = kernel([STUCK]);
  await expect(
    read(container(fifth, { ledger }).chunk(), "same-first.test"),
  ).rejects.toBeInstanceOf(YardReaderStopped);
  expect(fifth.created()).toBe(1);
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) =>
        id.startsWith("kernel-yards:stopped:same-first.test:"),
      ),
  ).toHaveLength(1);
});

test("when the daily bad-boot cap is already spent, a bad fresh browser falls through to per-host replaced, retires b1, and all 8 queued yards recover on b2", async () => {
  const ledger = KernelUsageStoreContext.inMemory(
    [1, 2, 3].map((n) => ({
      id: `kernel-yards:bad-boot:2026-12-31:${n}`,
      source: "urgiis",
      mode: "headful" as const,
      startedAt: DAY,
      endedAt: DAY,
    })),
  );
  let browsers = 0;
  const openCallsByBrowser = new Map<string, string[]>();
  const deleted: string[] = [];
  const fetch = async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (init.method === "DELETE") {
      deleted.push(path.split("/")[2] ?? "");
      return new Response(null, { status: 204 });
    }
    if (path === "/browsers") {
      return Response.json({
        session_id: `b${++browsers}`,
        cdp_ws_url: "wss://kernel.test/",
      });
    }
    const browserId = path.split("/")[2] ?? "";
    const body: unknown = JSON.parse(String(init.body));
    const code = String(Object(body).code);
    const tab = String(Object(body).executor);
    if (code.includes("page.goto(")) {
      const list = openCallsByBrowser.get(browserId) ?? [];
      list.push(tab);
      openCallsByBrowser.set(browserId, list);
      await Promise.resolve();
      return Response.json({
        success: true,
        result: browserId === "b1" ? STUCK : OPEN,
      });
    }
    return Response.json({ success: true, result: PAGE });
  };
  const reader = kernelYardReader(
    { apiKey: "secret-key", ledger, spent: async () => null },
    {
      state: KernelYardState.create(),
      fetch,
      now: () => DAY,
      sleep: async () => {},
      log: () => {},
    },
  );
  const hosts = Array.from({ length: 8 }, (_, i) => `yard-${i + 1}.test`);
  const results = await Promise.all(hosts.map((host) => read(reader, host)));
  expect(results.every((page) => page.status === 200)).toBe(true);
  expect(browsers).toBe(2);
  expect(openCallsByBrowser.get("b1")).toEqual(["yard-1-test"]);
  expect(openCallsByBrowser.get("b2")).toHaveLength(8);
  expect(deleted).toContain("b1");
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:replaced:")),
  ).toHaveLength(1);
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:replaced:yard-1.test:")),
  ).toHaveLength(1);
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:bad-boot:2026-12-31:")),
  ).toEqual([]);
  expect(
    (await ledger.listSince("urgiis", DAY)).filter(({ id }) =>
      id.startsWith("kernel-yards:bad-boot:2026-12-31:"),
    ),
  ).toHaveLength(3);
  expect(
    ledger
      .recordedEntries()
      .filter(({ id }) => id.startsWith("kernel-yards:stopped:")),
  ).toEqual([]);
  await reader.settle();
  await reader.release();
});

test("an abort that fires during ledger reads defers cleanly without spinning up a browser", async () => {
  const controller = new AbortController();
  const baseLedger = KernelUsageStoreContext.inMemory();
  const server = kernel([]);
  const reader = kernelYardReader(
    {
      apiKey: "secret-key",
      ledger: {
        ...baseLedger,
        listSince: async (source, sinceMs) => {
          const rows = await baseLedger.listSince(source, sinceMs);
          controller.abort(new DOMException("chunk ended", "AbortError"));
          return rows;
        },
      },
      spent: async () => null,
    },
    {
      state: KernelYardState.create(),
      fetch: server.fetch,
      now: () => DAY,
      sleep: async () => {},
      log: () => {},
    },
  );
  const error = await reader
    .read("https://yard.test/parts/FORD", "https://yard.test/parts/makes/", {
      signal: controller.signal,
      timeoutMs: 40_000,
      pacingMs: 0,
    })
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(YardReaderDeferred);
  expect(server.calls).toEqual([]);
});

test("two expired pages racing outside openTurn only spend one per-host replacement marker", async () => {
  let browsers = 0;
  let releaseBoth: () => void = () => undefined;
  let arrived = 0;
  let resolveArrived: () => void = () => undefined;
  const bothArrived = new Promise<void>((resolve) => {
    resolveArrived = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });
  const ledger = KernelUsageStoreContext.inMemory();
  const delayedLedger = {
    ...ledger,
    listSince: async (source: string, sinceMs: number) => {
      await Promise.resolve();
      await Promise.resolve();
      return ledger.listSince(source, sinceMs);
    },
  };
  let readCalls = 0;
  const fetch = async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/browsers") {
      return Response.json({
        session_id: `b${++browsers}`,
        cdp_ws_url: "wss://kernel.test/",
      });
    }
    const browserId = path.split("/")[2] ?? "";
    const body: unknown = JSON.parse(String(init.body));
    const code = String(Object(body).code);
    if (code.includes("page.goto(")) {
      return Response.json({ success: true, result: OPEN });
    }
    if (browserId === "b1") {
      readCalls++;
      // First two reads (one per yard) open their tabs; next two reads return
      // challenged -> each reopens and hits challenged again -> both exit
      // attempt() with `{ stuck }` concurrently outside openTurn.
      if (readCalls <= 2) {
        return Response.json({ success: true, result: PAGE });
      }
      if (readCalls >= 5) {
        if (++arrived === 2) resolveArrived();
        await barrier;
      }
      return Response.json({ success: true, result: CHALLENGED });
    }
    return Response.json({ success: true, result: PAGE });
  };
  const reader = kernelYardReader(
    { apiKey: "secret-key", ledger: delayedLedger, spent: async () => null },
    {
      state: KernelYardState.create(),
      fetch,
      now: () => DAY,
      sleep: async () => {},
      log: () => {},
    },
  );
  await Promise.all([read(reader, "a.test"), read(reader, "b.test")]);
  const racing = Promise.all([read(reader, "a.test"), read(reader, "b.test")]);
  await bothArrived;
  releaseBoth();
  const [ra, rb] = await racing;
  expect(ra.status).toBe(200);
  expect(rb.status).toBe(200);
  expect(browsers).toBe(2);
  const replaced = ledger
    .recordedEntries()
    .filter(({ id }) => id.startsWith("kernel-yards:replaced:"))
    .map(({ id }) => id.split(":")[2]);
  expect(replaced).toHaveLength(1);
  await reader.release();
});

test("queued yard's per-yard timeout starts when it acquires openTurn, not while waiting in line", async () => {
  let browsers = 0;
  const fetch = async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/browsers") {
      return Response.json({
        session_id: `b${++browsers}`,
        cdp_ws_url: "wss://kernel.test/",
      });
    }
    const body: unknown = JSON.parse(String(init.body));
    const code = String(Object(body).code);
    const tab = String(Object(body).executor);
    if (code.includes("page.goto(")) {
      // First yard holds openTurn for 90ms; second yard has timeoutMs = 60ms.
      await Bun.sleep(tab === "slow-first-test" ? 90 : 10);
      init.signal?.throwIfAborted();
      return Response.json({ success: true, result: OPEN });
    }
    return Response.json({ success: true, result: PAGE });
  };
  const reader = kernelYardReader(
    {
      apiKey: "secret-key",
      ledger: KernelUsageStoreContext.inMemory(),
      spent: async () => null,
    },
    {
      state: KernelYardState.create(),
      fetch,
      now: () => DAY,
      sleep: async () => {},
      log: () => {},
    },
  );
  const [r1, r2] = await Promise.all([
    reader.read(
      "https://slow-first.test/parts/FORD",
      "https://slow-first.test/parts/makes/",
      { signal: AbortSignal.timeout(5_000), timeoutMs: 2_000, pacingMs: 0 },
    ),
    reader.read(
      "https://queued-healthy.test/parts/FORD",
      "https://queued-healthy.test/parts/makes/",
      { signal: AbortSignal.timeout(5_000), timeoutMs: 60, pacingMs: 0 },
    ),
  ]);
  expect(r1.status).toBe(200);
  expect(r2.status).toBe(200);
  await reader.release();
});

test("an aborted yard waiting in the open queue does not block the next yard", async () => {
  let releaseFirstOpen: () => void = () => undefined;
  let browsers = 0;
  let resolveStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const fetch = async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/browsers") {
      return Response.json({
        session_id: `b${++browsers}`,
        cdp_ws_url: "wss://kernel.test/",
      });
    }
    const body: unknown = JSON.parse(String(init.body));
    const code = String(Object(body).code);
    const tab = String(Object(body).executor);
    if (code.includes("page.goto(")) {
      if (tab === "first-test") {
        resolveStarted();
        await new Promise<void>((resolve) => {
          releaseFirstOpen = resolve;
        });
      }
      return Response.json({ success: true, result: OPEN });
    }
    return Response.json({ success: true, result: PAGE });
  };
  const ledger = KernelUsageStoreContext.inMemory();
  const reader = kernelYardReader(
    { apiKey: "secret-key", ledger, spent: async () => null },
    {
      state: KernelYardState.create(),
      fetch,
      now: () => DAY,
      sleep: async () => {},
      log: () => {},
    },
  );
  const first = read(reader, "first.test");
  await started;
  const controller = new AbortController();
  const second = reader.read(
    "https://second.test/parts/FORD",
    "https://second.test/parts/makes/",
    { signal: controller.signal, timeoutMs: 40_000, pacingMs: 0 },
  );
  const third = read(reader, "third.test");
  // Let second and third enter `withOpenTurn` behind first before aborting.
  await Bun.sleep(5);
  controller.abort(new DOMException("aborted", "AbortError"));
  const secondError = await second.catch((cause: unknown) => cause);
  expect(secondError).toBeInstanceOf(YardReaderDeferred);
  expect(String(secondError)).toContain("aborted");
  releaseFirstOpen();
  const [r1, r3] = await Promise.all([first, third]);
  expect(r1.status).toBe(200);
  expect(r3.status).toBe(200);
  await reader.release();
});

test("an expired pass reopens the yard in the same browser", async () => {
  const server = kernel([OPEN, CHALLENGED, OPEN, PAGE]);
  expect((await read(container(server).chunk())).status).toBe(200);
  expect(server.created()).toBe(1);
});

test("a yard that stays on the check gets one new browser, then stops for the day", async () => {
  const server = kernel([STUCK, STUCK]);
  const { chunk, ledger, clock } = container(server);
  const reader = chunk();
  await expect(read(reader)).rejects.toBeInstanceOf(YardReaderStopped);
  await reader.settle();
  expect(server.names()).toEqual([
    "create",
    "run b1",
    "delete b1",
    "create",
    "run b2",
  ]);

  // Not even a restarted container visits it again that day.
  const restarted = kernel([OPEN, PAGE]);
  const later = container(restarted, { ledger });
  later.clock.now = clock.now + 3_600_000;
  await expect(read(later.chunk())).rejects.toBeInstanceOf(YardReaderStopped);
  expect(restarted.calls).toEqual([]);
  later.clock.now = DAY + 24 * 3_600_000;
  expect((await read(later.chunk())).status).toBe(200);
});

test("one per-host replacement a day holds across chunks and restarts once a browser has opened a yard", async () => {
  const server = kernel([OPEN, PAGE, STUCK, OPEN, PAGE]);
  const { chunk, ledger } = container(server);
  const reader = chunk();
  expect((await read(reader, "healthy.test")).status).toBe(200);
  expect((await read(reader, "yard.test")).status).toBe(200);
  await reader.settle();
  const restarted = kernel([OPEN, PAGE, STUCK]);
  const later = container(restarted, { ledger }).chunk();
  expect((await read(later, "healthy.test")).status).toBe(200);
  await expect(read(later, "yard.test")).rejects.toBeInstanceOf(
    YardReaderStopped,
  );
  expect(restarted.created()).toBe(1);
});

test("a browser Kernel closed is replaced once, and a stopped yard does not hold back another", async () => {
  const server = kernel([OPEN, PAGE, GONE, OPEN, PAGE, GONE, OPEN, PAGE]);
  const reader = container(server).chunk();
  await read(reader);
  expect((await read(reader)).status).toBe(200);
  expect(server.created()).toBe(2);
  await expect(read(reader)).rejects.toBeInstanceOf(YardReaderStopped);
  expect((await read(reader, "other.test")).status).toBe(200);
  expect(server.created()).toBe(3);
});

test("a browser left idle past Kernel's limit is not counted as a replacement", async () => {
  const server = kernel([OPEN, PAGE, OPEN, PAGE]);
  const { chunk, clock, ledger } = container(server);
  const first = chunk();
  await read(first);
  await first.settle();
  clock.now += 10 * 60_000;
  const second = chunk();
  await read(second);
  await second.settle();
  expect(server.created()).toBe(2);
  expect(
    ledger.recordedEntries().filter(({ id }) => id.includes("replaced")),
  ).toEqual([]);
});

test("a spent cap or unreadable ledger opens no browser", async () => {
  const server = kernel([]);
  const capped = container(server, { spent: () => "the cap is spent" });
  await expect(read(capped.chunk())).rejects.toThrow("the cap is spent");
  const unreadable = kernelYardReader(
    {
      apiKey: "secret-key",
      ledger: KernelUsageStoreContext.unreadable("R2 is down"),
      spent: async () => null,
    },
    { state: KernelYardState.create(), fetch: server.fetch },
  );
  await expect(read(unreadable)).rejects.toThrow("R2 is down");
  expect(server.calls).toEqual([]);
});

test("a chunk records the browser's time once and logs each yard without secrets", async () => {
  const server = kernel([OPEN, PAGE, PAGE, PAGE, PAGE]);
  const { chunk, clock, ledger, lines } = container({
    ...server,
    // Each call takes a second.
    fetch: async (url, init) => {
      clock.now += 1_000;
      return server.fetch(url, init);
    },
  });
  for (const seconds of [20, 30]) {
    const reader = chunk();
    await read(reader);
    clock.now += seconds * 1_000;
    await read(reader);
    await reader.settle();
  }
  const browsers = ledger
    .recordedEntries()
    .filter(({ id }) => id.startsWith("kernel-yards:browser:"));
  expect(browsers).toHaveLength(1);
  expect(browsers[0]?.startedAt).toBe(DAY);
  expect(browsers[0]?.endedAt).toBeGreaterThan(DAY + 50_000);
  expect(JSON.parse(lines[0] ?? "")).toMatchObject({
    event: "kernel_yard_chunk",
    host: "yard.test",
    opened: true,
    opens: 1,
  });
  // The logged cost is the ledger's, without its allowance for idling down.
  const logged = lines
    .map((line) => Number(JSON.parse(line).usd))
    .reduce((sum, usd) => sum + usd, 0);
  const billed = (browsers[0]?.endedAt ?? 0) - DAY - 15_000;
  expect(logged).toBeCloseTo(((billed / 1_000) * 0.48) / 3_600, 4);
  // The same figures travel in the chunk's reply.
  expect(
    ledger
      .recordedYardReads()
      .map((read) => ({ event: "kernel_yard_chunk", ...read })),
  ).toEqual(lines.map((line) => JSON.parse(line)));
  expect(lines.join()).not.toContain("secret-key");
});

test("a refused create costs nothing, keeps Kernel's text out, and only Kernel's own cap stops the yard", async () => {
  for (const [status, kind] of [
    [500, KernelYardReaderError],
    [429, ProviderCapacityDeferred],
    [529, ProviderCapacityDeferred],
    [403, YardReaderStopped],
  ] as const) {
    const ledger = KernelUsageStoreContext.inMemory();
    let creates = 0;
    const reader = kernelYardReader(
      { apiKey: "secret-key", ledger, spent: async () => null },
      {
        state: KernelYardState.create(),
        fetch: async () => {
          creates++;
          return new Response("wss://10.0.0.1/?jwt=abc", { status });
        },
      },
    );
    const failure = await read(reader).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(kind);
    expect(String(failure)).not.toContain("jwt");
    expect(creates).toBe(1);
    // Nothing billed, and the yard is neither replaced nor stopped.
    const rows = ledger.recordedEntries();
    expect(rows.filter((row) => row.endedAt !== row.startedAt)).toEqual([]);
    expect(rows.filter(({ id }) => /replaced|stopped/.test(id))).toEqual([]);
  }
});

test("yards wait ten minutes for room at Kernel, asking once a minute, then give up for the day", async () => {
  const server = kernel([]);
  let creates = 0;
  const full = {
    ...server,
    fetch: async () => {
      creates++;
      return new Response(null, { status: 429 });
    },
  };
  const { chunk, clock } = container(full);
  const attempt = () => read(chunk()).catch((cause: unknown) => cause);
  for (let second = 0; second < 600; second += 20) {
    clock.now = DAY + second * 1_000;
    expect(await attempt()).toBeInstanceOf(ProviderCapacityDeferred);
  }
  expect(creates).toBe(10);
  clock.now = DAY + 600_000;
  expect(await attempt()).toBeInstanceOf(YardReaderStopped);
  expect(creates).toBe(11);
});

test("room at Kernel after a wait lets the yards go on, and a later wait starts afresh", async () => {
  const answers = [429, 200, 429];
  const server = kernel([OPEN, PAGE]);
  const { chunk, clock } = container({
    ...server,
    fetch: async (url, init) =>
      new URL(url).pathname === "/browsers" && answers.shift() === 429
        ? new Response(null, { status: 429 })
        : server.fetch(url, init),
  });
  const attempt = async () => {
    const reader = chunk();
    const result = await read(reader).catch((cause: unknown) => cause);
    await reader.settle();
    return result;
  };
  expect(await attempt()).toBeInstanceOf(ProviderCapacityDeferred);
  clock.now = DAY + 5 * 60_000;
  expect(await attempt()).toMatchObject({ status: 200 });
  clock.now = DAY + 60 * 60_000;
  expect(await attempt()).toBeInstanceOf(ProviderCapacityDeferred);
});

test("failed pages reopen a yard without using it up, but refusals by the check and failed opens do", async () => {
  // Kernel reports a failed page as an unsuccessful run.
  const FAILED = { failed: true };
  const failing = (server: ReturnType<typeof kernel>) => ({
    ...server,
    fetch: async (url: string, init: RequestInit) => {
      const response = await server.fetch(url, init);
      if (response.status !== 200) return response;
      const body: unknown = await response.json();
      return JSON.stringify(body).includes('"failed":true')
        ? Response.json({ success: false })
        : Response.json(body);
    },
  });
  const tries = async (answers: unknown[], count: number) => {
    const server = kernel(answers);
    const reader = container(failing(server)).chunk();
    const results: unknown[] = [];
    for (let i = 0; i < count; i++)
      results.push(await read(reader).catch((cause: unknown) => cause));
    return { created: server.created(), results };
  };
  const pages = Array.from({ length: 9 }, () => [OPEN, FAILED]).flat();
  const slow = await tries([...pages, OPEN, PAGE], 10);
  expect(slow.created).toBe(1);
  expect(slow.results.at(-1)).toMatchObject({ status: 200 });

  const expiring = Array.from({ length: 3 }, () => [
    CHALLENGED,
    OPEN,
    PAGE,
  ]).flat();
  const checked = await tries([OPEN, ...expiring, CHALLENGED, OPEN, PAGE], 4);
  expect(checked.created).toBe(2);

  const closed = Array.from({ length: 4 }, () => FAILED);
  const down = await tries([...closed, OPEN, PAGE], 5);
  expect(down.created).toBe(2);
  expect(down.results.at(-1)).toMatchObject({ status: 200 });
});

test("a missing makes page never says that the page being read is gone", async () => {
  for (const status of [404, 410]) {
    const server = kernel([{ status, challenged: false }]);
    expect((await read(container(server).chunk())).status).toBe(502);
  }
});

test("a pass's browser is deleted when the Worker releases it, once", async () => {
  const server = kernel([OPEN, PAGE]);
  const state = KernelYardState.create();
  const reader = container(server, { state }).chunk();
  expect(await KernelYardState.release(state)).toBe(false);
  await read(reader);
  await reader.settle();
  expect(await KernelYardState.release(state)).toBe(true);
  expect(await KernelYardState.release(state)).toBe(false);
  expect(server.names().filter((name) => name === "delete b1")).toHaveLength(1);
});

test("releaseUrgiisChallengeReaderIfDone deletes the Kernel browser immediately once no unfinished Boat tenants remain, while settle still records spend", async () => {
  const server = kernel([OPEN, PAGE]);
  const state = KernelYardState.create();
  const { chunk, clock, ledger } = container(server, { state });
  const reader = chunk();
  await read(reader);
  clock.now += 10_000;
  const tenants = [
    { code: "http-1", transport: undefined },
    { code: "boat-1", transport: "boat" as const },
    { code: "boat-2", transport: "boat" as const },
  ];
  // Still one unfinished Boat tenant: browser stays held for the next chunk.
  expect(
    await releaseUrgiisChallengeReaderIfDone(
      tenants,
      { completed: [{ code: "boat-1", accepted: 4 }] },
      reader,
    ),
  ).toBe(false);
  expect(server.names().filter((name) => name === "delete b1")).toHaveLength(0);

  // Once all Boat tenants are completed (accepted or blocked), release deletes
  // the browser immediately even while http-1 is still unfinished.
  expect(
    await releaseUrgiisChallengeReaderIfDone(
      tenants,
      {
        completed: [
          { code: "boat-1", accepted: 4 },
          { code: "boat-2", blocked: "blocked" },
        ],
      },
      reader,
    ),
  ).toBe(true);
  expect(server.names().filter((name) => name === "delete b1")).toHaveLength(1);

  // Scope finalizer settle() still records the browser's usage row cleanly.
  await reader.settle();
  const rows = ledger
    .recordedEntries()
    .filter(({ id }) => id.startsWith("kernel-yards:browser:"));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.endedAt).toBeGreaterThan(DAY);
});

test("a browser is deleted for a new one after twenty minutes of use", async () => {
  const pages = Array.from({ length: 30 }, () => PAGE);
  const server = kernel([OPEN, ...pages.slice(0, 20), OPEN, ...pages]);
  const { chunk, clock, ledger } = container(server);
  for (let minute = 0; minute < 25; minute++) {
    const reader = chunk();
    await read(reader);
    await reader.settle();
    clock.now += 60_000;
  }
  expect(server.created()).toBe(2);
  expect(server.names().filter((name) => name === "delete b1")).toHaveLength(1);
  expect(
    ledger.recordedEntries().filter(({ id }) => id.includes("replaced")),
  ).toEqual([]);
});

test("three lost chunk replies in a day stop the yards, unvisited", async () => {
  const lost = (n: number, endedAt = DAY + 1_000) => ({
    id: `kernel-yards:chunk:run-${n}`,
    source: "urgiis",
    mode: "headful" as const,
    startedAt: DAY,
    endedAt,
  });
  const settled = [lost(8, DAY), lost(9, DAY)];
  const working = kernel([OPEN, PAGE]);
  const two = KernelUsageStoreContext.inMemory([lost(1), lost(2), ...settled]);
  expect((await read(container(working, { ledger: two }).chunk())).status).toBe(
    200,
  );
  const untouched = kernel([]);
  const three = KernelUsageStoreContext.inMemory([lost(1), lost(2), lost(3)]);
  await expect(
    read(container(untouched, { ledger: three }).chunk()),
  ).rejects.toBeInstanceOf(YardReaderStopped);
  expect(untouched.calls).toEqual([]);
});

/** TinyFish, answering each script with the next of `results`. */
function backupService(results: unknown[], onRun = () => {}) {
  const answers = [...results];
  const seen = { opened: 0, removed: 0, runs: 0 };
  const open: OpenBackupYardBrowser = async () => {
    seen.opened++;
    return {
      run: async () => {
        seen.runs++;
        onRun();
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
      },
      remove: async () => {
        seen.removed++;
        return true;
      },
    };
  };
  return { seen, open };
}
const events = (lines: string[]) =>
  lines.map((line) => String(JSON.parse(line).event));

test("a yard refused by Kernel is read through the backup for the rest of the day, and the others stay in Kernel", async () => {
  const server = kernel([OPEN, PAGE, STUCK, PAGE]);
  const backup = backupService([OPEN, PAGE, PAGE], () => {
    clock.now += 20_000;
  });
  const { chunk, clock, ledger, lines, state } = withState(server, backup.open);
  const first = chunk();
  await read(first, "good.test");
  expect((await read(first, "refused.test")).status).toBe(200);
  await read(first, "good.test");
  await first.settle();
  const second = chunk();
  await read(second, "refused.test");
  await second.settle();
  // Kernel's browser opened a yard, so it is not at fault and is kept.
  expect(server.created()).toBe(1);
  expect(backup.seen).toEqual({ opened: 1, removed: 0, runs: 3 });
  expect(events(lines)).toContain("kernel_yard_backup");
  // A minute of use, and the pause before the last page.
  const [row] = (await ledger.listSince("urgiis", 0)).filter(({ id }) =>
    id.startsWith("kernel-yards:backup-browser:refused.test:"),
  );
  if (typeof row?.endedAt !== "number")
    throw new Error("the backup's row was not closed");
  const usd = ((row.endedAt - row.startedAt) / 3_600_000) * 0.48;
  expect(usd).toBeCloseTo((1 + 3.5 / 60) * 0.002, 6);
  const yard = ledger
    .recordedYardReads()
    .find(({ host }) => host === "refused.test");
  expect(yard?.usd).toBeCloseTo((40 / 60) * 0.002, 4);
  expect(await KernelYardState.release(state)).toBe(true);
  expect(backup.seen.removed).toBe(1);
});

test("a yard the backup cannot open either stops for the day, without another try", async () => {
  const server = kernel([STUCK]);
  const backup = backupService([STUCK]);
  const { chunk } = withState(server, backup.open);
  await expect(read(chunk())).rejects.toBeInstanceOf(YardReaderStopped);
  await expect(read(chunk())).rejects.toBeInstanceOf(YardReaderStopped);
  expect(server.created()).toBe(1);
  expect(backup.seen).toEqual({ opened: 1, removed: 1, runs: 1 });
});

test("without a browser from the backup service, the yard gets a new Kernel browser", async () => {
  const server = kernel([STUCK, OPEN, PAGE]);
  const { chunk, lines } = withState(server, async () => {
    throw new BackupYardBrowserError("TinyFish answered HTTP 429.", false);
  });
  expect((await read(chunk())).status).toBe(200);
  expect(server.created()).toBe(2);
  expect(events(lines)).toEqual([
    "kernel_yard_backup",
    "kernel_yard_backup_failed",
    "kernel_yard_browser_replaced",
  ]);
});

/** TinyFish out of credit, counting the requests it gets. */
function outOfCredit() {
  const seen = { asked: 0 };
  const open = tinyfishBackup("key-1", {
    fetch: async () => {
      seen.asked++;
      return new Response(null, { status: 402 });
    },
  });
  return { seen, open };
}
const rowsOf = async (
  ledger: ReturnType<typeof KernelUsageStoreContext.inMemory>,
  kind: string,
) =>
  (await ledger.listSince("urgiis", 0)).filter(({ id }) =>
    id.startsWith(`kernel-yards:${kind}:`),
  );

test("TinyFish out of credit is asked once, costs nothing, and every yard finishes in Kernel", async () => {
  const server = kernel([
    ...[OPEN, PAGE], // good.test in b1
    ...[STUCK, OPEN, PAGE], // first.test moves to b2
    ...[STUCK, OPEN, PAGE], // second.test moves to b3
    ...[OPEN, PAGE], // good.test goes on in b3
    ...[OPEN, PAGE, PAGE], // first.test too, then second.test
  ]);
  const backup = outOfCredit();
  const { chunk, ledger, lines } = withState(server, backup.open);
  const first = chunk();
  for (const host of ["good.test", "first.test", "second.test", "good.test"])
    expect((await read(first, host)).status).toBe(200);
  await first.settle();
  const second = chunk();
  for (const host of ["first.test", "second.test"])
    expect((await read(second, host)).status).toBe(200);
  await second.settle();

  expect(backup.seen.asked).toBe(1);
  expect(server.created()).toBe(3);
  expect(
    events(lines).filter((event) => event === "kernel_yard_backup_failed"),
  ).toHaveLength(1);
  const asked = await rowsOf(ledger, "backup-browser");
  expect(asked).toHaveLength(1);
  expect(asked[0]?.endedAt).toBe(asked[0]?.startedAt);
  expect(await rowsOf(ledger, "backup-unavailable")).toHaveLength(1);
  // Neither yard moved, failed or stopped.
  for (const kind of ["backup", "backup-failed", "backup-refused", "stopped"])
    expect(await rowsOf(ledger, kind)).toEqual([]);
});

test("a yard that moved before the credit ran out gets its Kernel try and its new browser", async () => {
  for (const goodFirst of [true, false]) {
    const server = kernel([
      STUCK,
      ...(goodFirst ? [OPEN, PAGE] : []),
      ...[STUCK, OPEN, PAGE, PAGE],
      ...[OPEN, PAGE],
    ]);
    const credit = backupService([OPEN, PAGE]);
    const empty = outOfCredit();
    let paid = true;
    const { chunk, ledger, state } = withState(server, () =>
      paid ? credit.open() : empty.open(),
    );
    expect((await read(chunk(), "moved.test")).status).toBe(200);
    expect(await rowsOf(ledger, "backup")).toHaveLength(1);
    await KernelYardState.release(state);
    paid = false;
    if (goodFirst) await read(chunk(), "good.test");
    for (let i = 0; i < 2; i++)
      expect((await read(chunk(), "moved.test")).status).toBe(200);
    expect((await read(chunk(), "other.test")).status).toBe(200);
    expect(empty.seen.asked).toBe(1);
    expect(server.created()).toBe(3);
    for (const kind of ["backup-failed", "stopped"])
      expect(await rowsOf(ledger, kind)).toEqual([]);
  }
});

test("TinyFish is asked again the next UTC day", async () => {
  const server = kernel([STUCK, OPEN, PAGE, OPEN, PAGE, STUCK, OPEN, PAGE]);
  const backup = outOfCredit();
  const { chunk, clock } = withState(server, backup.open);
  await read(chunk());
  clock.now += 24 * 3_600_000;
  await read(chunk(), "good.test");
  await read(chunk());
  expect(backup.seen.asked).toBe(2);
});

type OpenScript = (page: unknown, date: unknown) => Promise<unknown>;
const AsyncFunction: new (
  page: string,
  date: string,
  code: string,
) => OpenScript = Object.getPrototypeOf(async () => undefined).constructor;

/** Runs an open script on a page that stays on the check until `clearsAt`, and
 * returns when and where it clicked. Its clock moves only as the script waits. */
async function runOpen(
  code: string,
  options: {
    clearsAt?: number;
    frame?: () => Promise<unknown>;
    /** The frames inside the page, each 1,000 pixels right of the last. */
    frames?: string[];
  } = {},
) {
  const loadMs = 2_000;
  let now = 0;
  let seen: (response: unknown) => void = () => undefined;
  const clicks: { at: number; x: number; y: number }[] = [];
  const main = {};
  const answer = (challenged: boolean) =>
    seen({
      frame: () => main,
      request: () => ({ isNavigationRequest: () => true }),
      status: () => (challenged ? 403 : 200),
      headers: () => (challenged ? { "cf-mitigated": "challenge" } : {}),
    });
  const frames = options.frames ?? [
    "https://challenges.cloudflare.com/turnstile/x",
  ];
  const page = {
    on: (_: string, listener: typeof seen) => {
      seen = listener;
    },
    off: () => undefined,
    mainFrame: () => main,
    goto: async () => {
      now += loadMs;
      answer(true);
    },
    waitForTimeout: async (ms: number) => {
      now += ms;
      if (now - loadMs >= (options.clearsAt ?? Infinity)) answer(false);
    },
    waitForLoadState: async () => undefined,
    frames: () => [
      { url: () => "https://yard.test/parts/makes/" },
      ...frames.map((url, i) => ({
        url: () => url,
        frameElement:
          options.frame ??
          (async () => ({
            boundingBox: async () => ({
              x: 100 + i * 1_000,
              y: 200,
              width: 300,
              height: 64,
            }),
          })),
      })),
    ],
    mouse: {
      click: async (x: number, y: number) => {
        clicks.push({ at: now - loadMs, x, y });
        throw new Error("the page moved on");
      },
    },
  };
  const result = await new AsyncFunction("page", "Date", code)(page, {
    now: () => now,
  });
  return { result, clicks, ms: now };
}

/** The open scripts that Kernel and the backup were sent, and the backup's limit. */
async function openScripts() {
  const server = kernel([STUCK]);
  const sent: { code: string; seconds: number }[] = [];
  const { chunk } = withState(server, async () => ({
    run: async (code, seconds) => {
      sent.push({ code, seconds });
      return sent.length === 1 ? OPEN : PAGE;
    },
    remove: async () => true,
  }));
  await read(chunk());
  const [backup] = sent;
  if (!backup) throw new Error("the backup was not used");
  return { kernel: String(server.calls[1]?.body.code), backup };
}

test("the backup clicks Cloudflare's box 8, 16 and 26 seconds after loading, and Kernel never does", async () => {
  const { kernel: kernelCode, backup } = await openScripts();
  expect(backup.seconds).toBe(50);
  const stuck = await runOpen(backup.code);
  expect(stuck.clicks).toEqual(
    [8_000, 16_000, 26_000].map((at) => ({ at, x: 130, y: 232 })),
  );
  expect(stuck.result).toEqual(STUCK);
  expect(stuck.ms).toBe(40_000);

  const inKernel = await runOpen(kernelCode);
  expect(inKernel.clicks).toEqual([]);
  expect(inKernel.ms).toBe(35_000);
  expect(kernelCode).not.toMatch(/mouse|challenges\.cloudflare/);
});

test("the backup stops clicking once the check clears", async () => {
  const { backup } = await openScripts();
  for (const [clearsAt, clicks] of [
    [3_000, 0],
    [8_000, 0],
    [10_000, 1],
    [17_000, 2],
  ] as const) {
    const opened = await runOpen(backup.code, { clearsAt });
    expect(opened.result).toEqual(OPEN);
    expect(opened.clicks).toHaveLength(clicks);
    expect(opened.ms).toBe(2_000 + clearsAt);
  }
});

test("a check box that cannot be found is not clicked, and the open goes on", async () => {
  const { backup } = await openScripts();
  const gone = async () => {
    throw new Error("the frame was detached");
  };
  for (const frame of [
    gone,
    async () => null,
    async () => ({ boundingBox: gone }),
    async () => ({ boundingBox: async () => null }),
  ]) {
    const opened = await runOpen(backup.code, { clearsAt: 30_000, frame });
    expect(opened.result).toEqual(OPEN);
    expect(opened.clicks).toEqual([]);
  }
});

test("only a frame on Cloudflare's own host is clicked", async () => {
  const { backup } = await openScripts();
  const others = [
    "",
    "https://ads.test/frame?next=challenges.cloudflare.com",
    "https://challenges.cloudflare.com.ads.test/turnstile/x",
  ];
  expect((await runOpen(backup.code, { frames: others })).clicks).toEqual([]);
  const { clicks } = await runOpen(backup.code, {
    frames: [...others, "https://challenges.cloudflare.com/turnstile/x"],
  });
  expect(clicks.map(({ x }) => x)).toEqual([3_130, 3_130, 3_130]);
});

test("a browser Kernel closed is replaced at Kernel, not by the backup", async () => {
  const server = kernel([OPEN, GONE, OPEN, PAGE]);
  const backup = backupService([]);
  const { chunk } = withState(server, backup.open);
  expect((await read(chunk())).status).toBe(200);
  expect(server.created()).toBe(2);
  expect(backup.seen.opened).toBe(0);
});

test("a yard that keeps failing in the backup stops after four tries, leaving the budget to the others", async () => {
  const down = { status: 503, challenged: false };
  const broken = new Error("wss://secret.test closed");
  for (const answer of [down, broken]) {
    const server = kernel([STUCK, OPEN, PAGE]);
    const backup = backupService(Array.from({ length: 40 }, () => answer));
    const { chunk, ledger, clock } = withState(server, backup.open);
    const errors: string[] = [];
    for (let i = 0; i < 30; i++) {
      const reader = chunk();
      await read(reader).catch((cause: unknown) => errors.push(String(cause)));
      await reader.settle();
    }
    expect(backup.seen.runs).toBe(4);
    expect(backup.seen.removed).toBe(backup.seen.opened);
    expect(errors.join()).not.toContain("secret.test");
    expect(errors.at(-1)).toContain("already stopped earlier today");
    const spent = await KernelUsage.spentSinceUsd(
      ledger,
      "urgiis",
      new Date(DAY),
      new Date(clock.now),
    );
    expect(spent).toBeLessThan(0.15);
    expect((await read(chunk(), "good.test")).status).toBe(200);
  }
});

test("a site that is down is not moved to the backup", async () => {
  const down = { status: 503, challenged: false };
  const server = kernel(Array.from({ length: 40 }, () => down));
  const backup = backupService([]);
  const { chunk } = withState(server, backup.open);
  for (let i = 0; i < 30; i++) await read(chunk()).catch(() => undefined);
  expect(backup.seen.opened).toBe(0);
});

test("another yard goes on in Kernel while a backup browser is opening", async () => {
  const server = kernel([OPEN, PAGE, STUCK, OPEN, PAGE]);
  let give: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => {
    give = resolve;
  });
  const backup = backupService([OPEN, PAGE]);
  const { chunk } = withState(server, async () => {
    await slow;
    return backup.open();
  });
  const reader = chunk();
  await read(reader, "first.test");
  const moving = read(reader, "refused.test");
  expect((await read(reader, "other.test")).status).toBe(200);
  expect(backup.seen.opened).toBe(0);
  give();
  expect((await moving).status).toBe(200);
  expect(server.created()).toBe(1);
});

test("a yard whose pages keep meeting the check moves alone, and Kernel's browser stays", async () => {
  const server = kernel([OPEN, PAGE, OPEN, CHALLENGED, OPEN, CHALLENGED, PAGE]);
  const backup = backupService([OPEN, PAGE]);
  const { chunk } = withState(server, backup.open);
  const reader = chunk();
  await read(reader, "good.test");
  expect((await read(reader, "refused.test")).status).toBe(200);
  expect((await read(reader, "good.test")).status).toBe(200);
  expect(server.created()).toBe(1);
  expect(server.names().filter((name) => name.startsWith("delete"))).toEqual(
    [],
  );
  expect(backup.seen.opened).toBe(1);
});

test("a moved yard goes back to Kernel's rules when the service gives no more browsers", async () => {
  const server = kernel([STUCK, OPEN, PAGE, PAGE, PAGE, PAGE, PAGE]);
  const backup = backupService([OPEN, PAGE]);
  let asked = 0;
  const { chunk, state } = withState(server, async () => {
    if (++asked === 1) return backup.open();
    throw new BackupYardBrowserError("TinyFish answered HTTP 503.", true);
  });
  expect((await read(chunk())).status).toBe(200);
  await KernelYardState.release(state);
  for (let i = 0; i < 5; i++) expect((await read(chunk())).status).toBe(200);
  // Asked three more times, then left alone for the day.
  expect(asked).toBe(4);
  expect(server.created()).toBe(2);
});

test("a release stops a backup browser that was still opening", async () => {
  const server = kernel([STUCK]);
  const abort = new AbortController();
  let give: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => {
    give = resolve;
  });
  const backup = backupService([]);
  const { chunk, state } = withState(server, async () => {
    abort.abort(new Error("chunk over"));
    await slow;
    return backup.open();
  });
  const url = "https://yard.test/parts/FORD";
  const reader = chunk();
  await expect(
    reader.read(url, url, {
      timeoutMs: 40_000,
      pacingMs: 0,
      signal: abort.signal,
    }),
  ).rejects.toBeInstanceOf(YardReaderDeferred);
  await reader.settle();
  const released = KernelYardState.release(state);
  give();
  expect(await released).toBe(true);
  expect(backup.seen).toEqual({ opened: 1, removed: 1, runs: 0 });
  expect(state.backups.size).toBe(0);
});

test("a backup browser left unused for five minutes is replaced, which is no failure of the yard", async () => {
  const server = kernel([STUCK]);
  const backup = backupService([OPEN, PAGE, OPEN, PAGE]);
  const { chunk, clock, ledger } = withState(server, backup.open);
  const first = chunk();
  await read(first);
  await first.settle();
  clock.now += 301_000;
  const second = chunk();
  expect((await read(second)).status).toBe(200);
  await second.settle();
  expect(backup.seen).toEqual({ opened: 2, removed: 1, runs: 4 });
  for (const kind of ["backup-failed", "backup-refused", "stopped"])
    expect(await rowsOf(ledger, kind)).toEqual([]);
});

test("an idle or aged backup browser that a later chunk could not stop is counted for five more minutes", async () => {
  // Unused for too long, and used all along until it was too old.
  for (const gaps of [[301], [241, 241, 241]]) {
    let opened = 0;
    const { chunk, clock, ledger } = withState(kernel([STUCK]), async () => {
      opened++;
      let runs = 0;
      return {
        run: async () => (runs++ === 0 ? OPEN : PAGE),
        remove: async () => false,
      };
    });
    for (const gap of [0, ...gaps]) {
      expect(opened).toBe(gap === 0 ? 0 : 1);
      clock.now += gap * 1_000;
      const reader = chunk();
      await read(reader);
      await reader.settle();
    }
    expect(opened).toBe(2);
    const row = (await rowsOf(ledger, "backup-browser")).find(
      ({ startedAt }) => startedAt === DAY,
    );
    if (typeof row?.endedAt !== "number")
      throw new Error("the row was not closed");
    const seconds = gaps.reduce((sum, gap) => sum + gap, 0) + 300;
    const usd = ((row.endedAt - row.startedAt) / 3_600_000) * 0.48;
    expect(usd).toBeCloseTo((seconds / 60) * 0.002, 5);
  }
});

test("a backup browser that may exist is counted for its whole life, and one nobody could stop for five more minutes", async () => {
  for (const mayBeRunning of [true, false]) {
    const { chunk, ledger } = withState(
      kernel([STUCK, OPEN, PAGE]),
      async () => {
        throw new BackupYardBrowserError("no answer", mayBeRunning);
      },
    );
    await read(chunk());
    const rows = (await ledger.listSince("urgiis", 0)).filter(({ id }) =>
      id.startsWith("kernel-yards:backup-browser:"),
    );
    const [row] = rows;
    if (typeof row?.endedAt !== "number")
      throw new Error("the row was not closed");
    // Fifteen minutes at $0.002 a minute, in Kernel's time.
    const usd = ((row.endedAt - row.startedAt) / 3_600_000) * 0.48;
    expect(usd).toBeCloseTo(mayBeRunning ? 0.03 : 0, 4);
  }
  const { chunk, ledger } = withState(kernel([STUCK]), async () => ({
    run: async () => STUCK,
    remove: async () => false,
  }));
  const reader = chunk();
  await expect(read(reader)).rejects.toBeInstanceOf(YardReaderStopped);
  await reader.settle();
  const [row] = (await ledger.listSince("urgiis", 0)).filter(({ id }) =>
    id.startsWith("kernel-yards:backup-browser:"),
  );
  if (typeof row?.endedAt !== "number")
    throw new Error("the row was not closed");
  // It was stopped as soon as it opened, and ends after five minutes unused.
  expect(((row.endedAt - row.startedAt) / 3_600_000) * 0.48).toBeCloseTo(
    0.01,
    4,
  );
});

test("a spent cap opens no backup browser", async () => {
  const server = kernel([STUCK]);
  const backup = backupService([]);
  let asked = 0;
  // The cap is reached after Kernel's browser was allowed.
  const { chunk } = withState(server, backup.open, () =>
    ++asked > 2 ? "cap" : null,
  );
  await expect(read(chunk())).rejects.toThrow("cap");
  expect(backup.seen.opened).toBe(0);
});

test("the backup's cost counts against URG's caps", async () => {
  const server = kernel([STUCK]);
  const backup = backupService([OPEN, PAGE], () => {
    clock.now += 5 * 60_000;
  });
  const { chunk, ledger, clock } = withState(server, backup.open);
  // $0.89 of the day's $0.90 is spent already.
  await ledger.recordStart({
    id: "earlier",
    source: "urgiis",
    mode: "headful",
    startedAt: DAY,
  });
  await ledger.recordEnd("earlier", DAY + (0.89 / 0.48) * 3_600_000);
  const cap = () =>
    KernelUsage.capReached(ledger, "urgiis", new Date(clock.now));
  clock.now += 2 * 3_600_000;
  expect(await cap()).toBeNull();
  const reader = chunk();
  await read(reader);
  await reader.settle();
  expect((await cap())?.cap).toBe("daily");
});

test("an aborted backup read keeps the browser and opens the yard again", async () => {
  const server = kernel([STUCK]);
  const abort = new AbortController();
  const answers: unknown[] = [OPEN, "hang", OPEN, PAGE];
  let runs = 0;
  let opened = 0;
  const { chunk } = withState(server, async () => {
    opened++;
    return {
      run: async () => {
        runs++;
        const answer = answers.shift();
        if (answer !== "hang") return answer;
        abort.abort(new Error("chunk over"));
        return new Promise(() => undefined);
      },
      remove: async () => true,
    };
  });
  const url = "https://yard.test/parts/FORD";
  const options = { timeoutMs: 40_000, pacingMs: 0 };
  await expect(
    chunk().read(url, url, { ...options, signal: abort.signal }),
  ).rejects.toThrow("chunk over");
  expect((await read(chunk())).status).toBe(200);
  expect({ runs, opened }).toEqual({ runs: 4, opened: 1 });
});

function withState(
  server: ReturnType<typeof kernel>,
  backup: OpenBackupYardBrowser,
  spent?: () => string | null,
) {
  const state = KernelYardState.create();
  return { state, ...container(server, { state, backup, spent }) };
}
