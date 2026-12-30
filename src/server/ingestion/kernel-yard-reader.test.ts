import { expect, test } from "bun:test";
import { KernelUsageStoreContext } from "./kernel-usage-store";
import {
  kernelYardReader,
  KernelYardReaderError,
  KernelYardState,
  YardReaderStopped,
} from "./kernel-yard-reader";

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
    timeout_seconds: 300,
  });
});

test("yards share one browser, each in its own tab, one page at a time", async () => {
  const server = kernel([OPEN, OPEN, PAGE, PAGE, PAGE]);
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

test("one replacement a day also holds across chunks and restarts", async () => {
  const server = kernel([STUCK, OPEN, PAGE]);
  const { chunk, ledger } = container(server);
  const reader = chunk();
  expect((await read(reader)).status).toBe(200);
  await reader.settle();
  const restarted = kernel([STUCK]);
  await expect(
    read(container(restarted, { ledger }).chunk()),
  ).rejects.toBeInstanceOf(YardReaderStopped);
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
  expect(lines.join()).not.toContain("secret-key");
});

test("a refused create costs nothing, keeps Kernel's text out, and stops on Kernel's own cap", async () => {
  for (const [status, kind] of [
    [500, KernelYardReaderError],
    [429, KernelYardReaderError],
    [403, YardReaderStopped],
  ] as const) {
    const ledger = KernelUsageStoreContext.inMemory();
    const reader = kernelYardReader(
      { apiKey: "secret-key", ledger, spent: async () => null },
      {
        state: KernelYardState.create(),
        fetch: async () => new Response("wss://10.0.0.1/?jwt=abc", { status }),
      },
    );
    const failure = await read(reader).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(kind);
    expect(String(failure)).not.toContain("jwt");
    expect(
      ledger.recordedEntries().map((row) => (row.endedAt ?? 0) - row.startedAt),
    ).toEqual([0]);
  }
});
