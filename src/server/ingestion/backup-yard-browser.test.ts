import { expect, test } from "bun:test";
import { browserUseBackup } from "./backup-yard-browser";

const CDP = "wss://session-secret.test/abc";
const CREATED = { id: "s1", cdpUrl: CDP };

/** Browser Use, answering creates and stops in turn. */
function service(create: () => Response, stops: number[] = [200]) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  return {
    calls,
    fetch: async (url: string, init: RequestInit) => {
      calls.push({
        method: String(init.method),
        url,
        body: JSON.parse(String(init.body)),
      });
      return init.method === "POST"
        ? create()
        : new Response("{}", { status: stops.shift() ?? 200 });
    },
  };
}
const failure = async (work: Promise<unknown>) => {
  const cause: unknown = await work.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(cause instanceof Error)) throw new Error("it did not fail");
  expect(String(cause) + String(cause.cause)).not.toMatch(/secret|key-1/);
  return cause;
};

test("it asks for a browser with the service's own identity, which can be stopped before connecting", async () => {
  const { fetch, calls } = service(() => Response.json(CREATED));
  let connects = 0;
  const browser = await browserUseBackup("key-1", {
    fetch,
    connect: async () => {
      connects++;
      throw new Error("unused");
    },
  })();
  expect(await browser.remove()).toBe(true);
  expect(connects).toBe(0);
  expect(calls.map(({ method, body }) => [method, body])).toEqual([
    ["POST", { timeout: 20 }],
    ["PATCH", { action: "stop" }],
  ]);
});

test("a stop is sent at once, even when closing the browser never ends", async () => {
  const { fetch, calls } = service(() => Response.json(CREATED));
  const browser = await browserUseBackup("key-1", {
    fetch,
    connect: async () => ({
      page: Object.create(null),
      close: () => new Promise(() => undefined),
    }),
  })();
  expect(await browser.run("return 1 + 1;", 5)).toBe(2);
  expect(await browser.remove()).toBe(true);
  expect(calls.at(-1)?.method).toBe("PATCH");
});

test("a refused stop is sent once more, then reported", async () => {
  for (const [stops, stopped] of [
    [[503, 200], true],
    [[503, 503], false],
  ] as const) {
    const { fetch, calls } = service(() => Response.json(CREATED), [...stops]);
    const browser = await browserUseBackup("key-1", { fetch })();
    expect(await browser.remove()).toBe(stopped);
    expect(calls.filter(({ method }) => method === "PATCH")).toHaveLength(2);
  }
});

test("a create says whether a browser may be running, and never names the session or key", async () => {
  const cases: [() => Response, boolean][] = [
    [() => new Response("key-1 has no credit", { status: 402 }), false],
    [() => new Response(CDP, { status: 503 }), true],
    [() => new Response(CDP), true],
    [() => Response.json({ cdpUrl: CDP }), true],
    [
      () => {
        throw new Error(CDP);
      },
      true,
    ],
  ];
  for (const [create, mayBeRunning] of cases) {
    const { fetch } = service(create);
    const cause = await failure(browserUseBackup("key-1", { fetch })());
    expect(cause).toHaveProperty("mayBeRunning", mayBeRunning);
  }
});

test("only an account without credit makes the service unavailable", async () => {
  for (const status of [400, 402, 429, 503]) {
    const { fetch, calls } = service(() => new Response(null, { status }));
    const cause = await failure(browserUseBackup("key-1", { fetch })());
    expect(cause).toHaveProperty("unavailable", status === 402);
    expect(calls).toHaveLength(1);
  }
});

test("a failed connection does not name the session, and a silent page times out", async () => {
  const { fetch } = service(() => Response.json(CREATED));
  const lost = await browserUseBackup("key-1", {
    fetch,
    connect: async (url) => {
      throw new Error(`could not reach ${url}`);
    },
  })();
  await failure(lost.run("return 1;", 5));
  const silent = await browserUseBackup("key-1", {
    fetch,
    connect: async () => ({
      page: Object.create(null),
      close: async () => undefined,
    }),
  })();
  expect(
    String(await failure(silent.run("await new Promise(() => {});", 0.01))),
  ).toContain("did not answer");
});
