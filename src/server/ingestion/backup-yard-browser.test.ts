import { expect, test } from "bun:test";
import {
  backupBrowserUsd,
  BackupYardBrowserError,
  tinyfishBackup,
} from "./backup-yard-browser";

const CDP = "wss://session-secret.test/abc";
const CREATED = { session_id: "session-secret/1", cdp_url: CDP };

/** TinyFish, answering creates and stops in turn. */
function service(create: () => Response, stops: number[] = [204]) {
  const calls: {
    method: string;
    url: string;
    headers: unknown;
    body: unknown;
  }[] = [];
  return {
    calls,
    fetch: async (url: string, init: RequestInit) => {
      calls.push({
        method: String(init.method),
        url,
        headers: init.headers,
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      return init.method === "POST"
        ? create()
        : new Response(null, { status: stops.shift() ?? 204 });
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
  const browser = await tinyfishBackup("key-1", {
    fetch,
    connect: async () => {
      connects++;
      throw new Error("unused");
    },
  })();
  expect(await browser.remove()).toBe(true);
  expect(connects).toBe(0);
  expect(calls).toEqual([
    {
      method: "POST",
      url: "https://api.browser.tinyfish.ai",
      headers: { "X-API-Key": "key-1", "Content-Type": "application/json" },
      body: { timeout_seconds: 300 },
    },
    {
      method: "DELETE",
      url: "https://api.browser.tinyfish.ai/session-secret%2F1",
      headers: { "X-API-Key": "key-1" },
      body: null,
    },
  ]);
});

test("a browser costs $0.002 a minute", () => {
  expect(backupBrowserUsd({ ms: 0 })).toBe(0);
  expect(backupBrowserUsd({ ms: 90_000 })).toBeCloseTo(0.003, 10);
  expect(backupBrowserUsd({ ms: 15 * 60_000 })).toBeCloseTo(0.03, 10);
});

test("a stop is sent at once, even when closing the browser never ends", async () => {
  const { fetch, calls } = service(() => Response.json(CREATED));
  const browser = await tinyfishBackup("key-1", {
    fetch,
    connect: async () => ({
      page: Object.create(null),
      close: () => new Promise(() => undefined),
    }),
  })();
  expect(await browser.run("return 1 + 1;", 5)).toBe(2);
  expect(await browser.remove()).toBe(true);
  expect(calls.at(-1)?.method).toBe("DELETE");
});

test("a refused stop is sent once more, then reported, and a browser already gone counts as stopped", async () => {
  for (const [stops, stopped, sent] of [
    [[204], true, 1],
    [[404], true, 1],
    [[503, 204], true, 2],
    [[503, 503], false, 2],
  ] as const) {
    const { fetch, calls } = service(() => Response.json(CREATED), [...stops]);
    const browser = await tinyfishBackup("key-1", { fetch })();
    expect(await browser.remove()).toBe(stopped);
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(
      sent,
    );
  }
});

test("a create says whether a browser may be running, and never names the session or key", async () => {
  const cases: [() => Response, boolean][] = [
    [() => new Response("key-1 has no credit", { status: 402 }), false],
    [() => new Response(CDP, { status: 503 }), true],
    [() => new Response(CDP), true],
    [() => Response.json({ cdp_url: CDP }), true],
    [() => Response.json({ session_id: "", cdp_url: CDP }), true],
    [() => Response.json({ session_id: "session-secret", cdp_url: "" }), true],
    [
      () => {
        throw new Error(CDP);
      },
      true,
    ],
  ];
  for (const [create, mayBeRunning] of cases) {
    const { fetch } = service(create);
    const cause = await failure(tinyfishBackup("key-1", { fetch })());
    expect(cause).toHaveProperty("mayBeRunning", mayBeRunning);
  }
});

test("only an account without credit makes the service unavailable", async () => {
  for (const status of [400, 402, 429, 503]) {
    const { fetch, calls } = service(() => new Response(null, { status }));
    const cause = await failure(tinyfishBackup("key-1", { fetch })());
    expect(cause).toHaveProperty("unavailable", status === 402);
    expect(calls).toHaveLength(1);
  }
});

/** An answer whose body fails when it is cancelled, as a cut-off one does. */
const cutOff = (status: number) =>
  new Response(
    new ReadableStream({
      cancel: () => {
        throw new Error("the stream was cut off");
      },
    }),
    { status },
  );

test("a cut-off refusal still says that the account has no credit", async () => {
  const { fetch } = service(() => cutOff(402));
  const cause = await failure(tinyfishBackup("key-1", { fetch })());
  expect(cause).toBeInstanceOf(BackupYardBrowserError);
  expect(cause).toMatchObject({ unavailable: true, mayBeRunning: false });
});

test("a cut-off answer to a stop does not make the stop fail", async () => {
  for (const [status, stopped] of [
    [200, true],
    [404, true],
    [503, false],
  ] as const) {
    const browser = await tinyfishBackup("key-1", {
      fetch: async (_, { method }) =>
        method === "POST" ? Response.json(CREATED) : cutOff(status),
    })();
    expect(await browser.remove()).toBe(stopped);
  }
});

test("a failed connection does not name the session, and a silent page times out", async () => {
  const { fetch } = service(() => Response.json(CREATED));
  const lost = await tinyfishBackup("key-1", {
    fetch,
    connect: async (url) => {
      throw new Error(`could not reach ${url}`);
    },
  })();
  await failure(lost.run("return 1;", 5));
  const silent = await tinyfishBackup("key-1", {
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
