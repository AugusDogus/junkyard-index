import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Effect, Exit } from "effect";
import {
  tinyfishBackup,
  type OpenBackupYardBrowser,
} from "./backup-yard-browser";
import { streamDdautoInventoryWithRequestGate } from "./ddauto-connector";
import { DdautoCursorSchema, type DdautoCursor } from "./ddauto-cursor";
import { DDAUTO_QUERY_BODY } from "./ddauto-parser";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  ddautoTestOwner,
  ddautoTestPublished,
  ddautoTestPublishedUrl,
  ddautoTestRecord,
  ddautoTestRecords,
  ddautoTestRows,
  ddautoTestSnapshot,
  ddautoTestSnapshotWithColor,
} from "./ddauto-test-fixtures";
import type { DdautoCanonicalVehicle, DdautoRecord } from "./ddauto-transform";
import {
  DDAUTO_APP_ORIGIN,
  DDAUTO_INVENTORY_URL,
  DDAUTO_OWNER_URL,
  DDAUTO_QUERY_URL,
} from "./ddauto-yard-metadata";

const originalFetch = globalThis.fetch;
const originalProxy = process.env.INGESTION_PROXY_URL;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalProxy === undefined) delete process.env.INGESTION_PROXY_URL;
  else process.env.INGESTION_PROXY_URL = originalProxy;
  setSystemTime();
});

const CDP = "wss://session-secret.test/abc";
/** TinyFish with a page that runs the crawler's own scripts. The page shows
 * Cloudflare's check until its box is clicked `clicksNeeded` times. */
function hostedBrowser(
  options: {
    create?: () => Response;
    clicksNeeded?: number;
    landing?: number;
    frameUrl?: string;
    stops?: number[];
    evaluateError?: Error;
  } = {},
) {
  const seen = { creates: 0, stops: 0, clicks: 0, goto: [] as string[] };
  const stops = [...(options.stops ?? [])];
  let evaluating = 0;
  let onResponse: (response: unknown) => void = () => undefined;
  const main = {};
  const answer = (status: number, headers: Record<string, string>) =>
    onResponse({
      frame: () => main,
      request: () => ({ isNavigationRequest: () => true }),
      status: () => status,
      headers: () => headers,
    });
  const land = () =>
    seen.clicks < (options.clicksNeeded ?? 0)
      ? answer(403, { server: "cloudflare", "cf-mitigated": "challenge" })
      : answer(options.landing ?? 200, {});
  const page = Object.assign(Object.create(null), {
    mainFrame: () => main,
    on: (_event: string, listener: typeof onResponse) => {
      onResponse = listener;
    },
    off: () => undefined,
    goto: async (url: string) => {
      seen.goto.push(url);
      land();
    },
    waitForLoadState: async () => undefined,
    waitForTimeout: async (ms: number) => {
      setSystemTime(Date.now() + ms);
    },
    frames: () => [
      {
        url: () => options.frameUrl ?? "https://challenges.cloudflare.com/x",
        frameElement: async () => ({
          boundingBox: async () => ({ x: 10, y: 20, width: 300, height: 60 }),
        }),
      },
    ],
    mouse: {
      click: async () => {
        seen.clicks++;
        land();
        throw new Error("the page moved on");
      },
    },
    evaluate: async (
      script: (argument: unknown) => Promise<unknown>,
      argument: unknown,
    ) => {
      if (options.evaluateError) throw options.evaluateError;
      evaluating++;
      try {
        return await script(argument);
      } finally {
        evaluating--;
      }
    },
  });
  const open: OpenBackupYardBrowser = tinyfishBackup("key-1", {
    fetch: async (_url, init) => {
      if (init.method === "DELETE") {
        seen.stops++;
        return new Response(null, { status: stops.shift() ?? 204 });
      }
      seen.creates++;
      return (
        options.create?.() ??
        Response.json({ session_id: "session-secret", cdp_url: CDP })
      );
    },
    connect: async () => ({ page, close: async () => undefined }),
  });
  return { open, seen, inPage: () => evaluating > 0 };
}
type HostedBrowser = ReturnType<typeof hostedBrowser>;
/** The browser that `run` uses, which `mockInventory` renews. */
let hosted = hostedBrowser();
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
type ResponseKind = "owner" | "snapshot" | "published" | "rows";
function mockInventory(
  options: {
    records?: readonly DdautoRecord[];
    rewrite?: (body: string, kind: ResponseKind, ordinal: number) => string;
    response?: (body: string, kind: ResponseKind) => Response;
    browser?: HostedBrowser;
  } = {},
) {
  const browser = options.browser ?? hostedBrowser();
  hosted = browser;
  const requests: ResponseKind[] = [];
  let snapshots = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      let kind: ResponseKind;
      if (url === DDAUTO_OWNER_URL) kind = "owner";
      else if (
        url ===
        DDAUTO_APP_ORIGIN +
          "/api/container/playerFunctionCritical/getAppSnapshot"
      ) {
        kind = "snapshot";
        snapshots++;
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe('{"appID":"Ws6yVYonyVyaoiyrIvyP"}');
      } else if (url === ddautoTestPublishedUrl.split("#")[0]) {
        kind = "published";
      } else if (url === DDAUTO_QUERY_URL) {
        kind = "rows";
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(DDAUTO_QUERY_BODY);
      } else throw new Error("Unexpected DD Auto request");
      // Cloudflare refuses Glide from outside the page, and the page's origin
      // cannot read the other two.
      expect(browser.inPage()).toBe(kind === "snapshot" || kind === "rows");
      requests.push(kind);
      const bodies = {
        owner: ddautoTestOwner,
        snapshot: ddautoTestSnapshot,
        published: ddautoTestPublished,
        rows: ddautoTestRows(options.records),
      };
      const body =
        options.rewrite?.(bodies[kind], kind, snapshots) ?? bodies[kind];
      return (
        options.response?.(body, kind) ??
        new Response(body, {
          headers: {
            "content-type":
              kind === "owner"
                ? "text/html; charset=UTF-8"
                : "application/json",
          },
        })
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
}
const run = (
  onBatch = (_batch: DdautoCanonicalVehicle[]) => Effect.void,
  cursor?: DdautoCursor,
  maxPages = 1,
) =>
  Effect.runPromise(
    streamDdautoInventoryWithRequestGate(
      {
        onBatch,
        startCursor: cursor,
        maxPages,
      },
      gate,
      hosted.open,
    ),
  );

const validColorColumn = {
  name: "FYX7j",
  displayName: "Color",
  type: { kind: "string" },
  isUserSpecific: false,
  isProtected: false,
  fromNativeTable: true,
};
test.each([
  ["absent", null],
  ["relabelled", { ...validColorColumn, displayName: "Notes" }],
  ["renamed", { ...validColorColumn, name: "other" }],
  ["protected", { ...validColorColumn, isProtected: true }],
  ["user-specific", { ...validColorColumn, isUserSpecific: true }],
  ["wrong type", { ...validColorColumn, type: { kind: "number" } }],
  ["malformed", { name: "FYX7j" }],
  ["non-native", { ...validColorColumn, fromNativeTable: false }],
] as const)(
  "DD Auto nulls optional color from a stable %s binding without rejecting donors",
  async (_name, column) => {
    mockInventory({
      rewrite: (body, kind) =>
        kind === "snapshot" ? ddautoTestSnapshotWithColor(column) : body,
    });
    const vehicles: DdautoCanonicalVehicle[] = [];
    const result = await run((batch) =>
      Effect.sync(() => {
        vehicles.push(...batch);
      }),
    );
    expect(result.count).toBe(1);
    expect(result.accounting?.recordsRejected).toBe(0);
    expect(vehicles[0]?.color).toBeNull();
  },
);

test("DD Auto completes current native inventory after verifying owner, schema and status semantics", async () => {
  const records = [
    ddautoTestRecord,
    ...(["Premium Lot", "NOT AVAILABLE", "Killed"] as const).map(
      (status, i) => ({
        ...ddautoTestRecord,
        status,
        vin: "1N6AA06A04N00800" + i,
      }),
    ),
  ];
  const requests = mockInventory({ records });
  const vehicles: DdautoCanonicalVehicle[] = [];
  const yards: string[] = [];
  let gated = 0;
  const result = await Effect.runPromise(
    streamDdautoInventoryWithRequestGate(
      {
        onBatch: (batch) =>
          Effect.sync(() => {
            vehicles.push(...batch);
          }),
        onYards: (batch) =>
          Effect.sync(() => {
            yards.push(...batch.map((y) => y.code));
          }),
      },
      (request) =>
        Effect.sync(() => {
          gated++;
        }).pipe(Effect.zipRight(request)),
      hosted.open,
    ),
  );
  expect(requests).toEqual([
    "owner",
    "snapshot",
    "published",
    "rows",
    "snapshot",
  ]);
  // The five reads and the opening of the Glide app.
  expect(gated).toBe(6);
  expect(hosted.seen).toEqual({
    creates: 1,
    stops: 1,
    clicks: 0,
    goto: [DDAUTO_INVENTORY_URL],
  });
  expect(result).toMatchObject({
    status: "complete",
    count: 1,
    pagesProcessed: 1,
    cursor: { source: "ddauto", phase: "complete" },
    accounting: {
      recordsProcessed: 4,
      recordsExcluded: 3,
      recordsRejected: 0,
      duplicateVehicles: 0,
    },
  });
  expect(vehicles.map((v) => v.vin)).toEqual([ddautoTestRecord.vin]);
  expect(yards).toEqual(["logan"]);
  expect(
    DdautoCursorSchema.parse(JSON.parse(JSON.stringify(result.cursor))),
  ).toEqual(result.cursor);
});

test("DD Auto preserves valid rejected VINs and applies its unchanged 10% cap to active main-yard rows", async () => {
  const records = ddautoTestRecords(10).map((r, i) =>
    i === 9 ? { ...r, model: "Unknown" } : r,
  );
  mockInventory({ records });
  const result = await run();
  expect(result.count).toBe(9);
  expect(result.accounting?.recordsRejected).toBe(1);
  expect(result.observedVins).toEqual(["1N6AA06A04N008009"]);
  const excluded = ddautoTestRecords(50).map((r) => ({
    ...r,
    status: "NOT AVAILABLE" as const,
    vin: r.vin.replace("008", "009"),
  }));
  mockInventory({
    records: [
      ...records.slice(0, 4),
      records[9] ?? ddautoTestRecord,
      ...excluded,
    ],
  });
  let callbacks = 0;
  await expect(
    run(() =>
      Effect.sync(() => {
        callbacks++;
      }),
    ),
  ).rejects.toThrow("10% rejection limit");
  expect(callbacks).toBe(0);
});

test.each(["Parts", "Killed"] as const)(
  "DD Auto rejects active VIN conflicts with %s",
  async (status) => {
    mockInventory({
      records: [ddautoTestRecord, { ...ddautoTestRecord, status }],
    });
    await expect(run()).rejects.toThrow("repeat an active VIN/serial");
  },
);

test("DD Auto admits nullable optional color and excludes duplicate inactive listings", async () => {
  mockInventory({
    records: [
      { ...ddautoTestRecord, color: "Unknown" },
      ...Array.from({ length: 2 }, () => ({
        ...ddautoTestRecord,
        status: "NOT AVAILABLE" as const,
        vin: "1N6AA06A04N008001",
      })),
    ],
  });
  const vehicles: DdautoCanonicalVehicle[] = [];
  const result = await run((batch) =>
    Effect.sync(() => {
      vehicles.push(...batch);
    }),
  );
  expect(result.count).toBe(1);
  expect(result.accounting?.recordsExcluded).toBe(2);
  expect(vehicles[0]).toMatchObject({
    color: null,
    stockNumber: null,
    availableDate: null,
    imageUrl: null,
    row: null,
  });
});

test.each([
  [
    "missing source total",
    (body: string, kind: ResponseKind) =>
      kind === "rows" ? body.replace('"Total"', '"Other"') : body,
  ],
  [
    "changed physical owner",
    (body: string, kind: ResponseKind) =>
      kind === "owner" ? body.replace("1976 W 200 N", "1977 W 200 N") : body,
  ],
  [
    "changed status semantics",
    (body: string, kind: ResponseKind) =>
      kind === "published"
        ? body.replace(
            "IS AVAILABLE TO BUY PARTS FROM",
            "WILL BE AVAILABLE SOON",
          )
        : body,
  ],
  [
    "publication drift",
    (body: string, kind: ResponseKind, ordinal: number) =>
      kind === "snapshot" && ordinal === 2
        ? body.replace("1781021574647", "1781021574648")
        : body,
  ],
] as const)("DD Auto blocks %s before callbacks", async (_name, rewrite) => {
  mockInventory({ rewrite });
  let callbacks = 0;
  await expect(
    run(() =>
      Effect.sync(() => {
        callbacks++;
      }),
    ),
  ).rejects.toThrow("previous inventory is preserved");
  expect(callbacks).toBe(0);
});

const responseBoundaries: ResponseInit[] = [
  { status: 206, headers: { "content-type": "text/html" } },
  {
    status: 200,
    headers: { "content-type": "text/html", "content-range": "bytes 0-20/100" },
  },
  { status: 403, headers: { "content-type": "text/html" } },
  { status: 200, headers: { "content-type": "application/json" } },
  {
    status: 200,
    headers: { "content-type": "text/html", "content-length": "1" },
  },
];
test.each(responseBoundaries)(
  "DD Auto rejects invalid HTTP or body boundaries (%#)",
  async (init) => {
    mockInventory({ response: (body) => new Response(body, init) });
    await expect(run()).rejects.toThrow("previous inventory is preserved");
  },
);

test("DD Auto rejects redirected responses without retrying", async () => {
  const requests = mockInventory({
    response: (body) => {
      const response = new Response(body, {
        headers: { "content-type": "text/html" },
      });
      Object.defineProperty(response, "url", { value: "https://example.com/" });
      return response;
    },
  });
  await expect(run()).rejects.toThrow("verified endpoint");
  expect(requests).toEqual(["owner"]);
});

test("DD Auto callback failures cannot return an advanced checkpoint", async () => {
  mockInventory();
  await expect(
    Effect.runPromise(
      streamDdautoInventoryWithRequestGate(
        {
          onBatch: () => Effect.fail(new Error("staging failed")),
        },
        gate,
        hosted.open,
      ),
    ),
  ).rejects.toThrow("staging failed");
});

test("DD Auto validates budgets and treats complete cursors idempotently", async () => {
  const requests = mockInventory();
  await expect(run(undefined, undefined, 0)).rejects.toThrow("catalog budget");
  expect(
    DdautoCursorSchema.safeParse({ source: "ddauto", phase: "page", page: 1 })
      .success,
  ).toBe(false);
  expect(
    (await run(undefined, { source: "ddauto", phase: "complete" }))
      .pagesProcessed,
  ).toBe(0);
  expect(requests).toEqual([]);
  expect(hosted.seen.creates).toBe(0);
});

const failureOf = async (work: Promise<unknown>) => {
  const cause: unknown = await work.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(cause instanceof Error)) throw new Error("it did not fail");
  expect(Bun.inspect(cause)).not.toMatch(/session-secret|key-1/);
  return cause.message;
};

test("DD Auto reads its own site through the proxy, and nothing else", async () => {
  process.env.INGESTION_PROXY_URL = "http://user:pass@proxy.test:1000";
  mockInventory();
  const answered = globalThis.fetch;
  const proxied: string[] = [];
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      if (init && "proxy" in init && init.proxy) proxied.push(String(input));
      return answered(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
  await run();
  expect(proxied).toEqual([DDAUTO_OWNER_URL]);
});

test("DD Auto stops without a TinyFish key and says what is missing", async () => {
  const requests = mockInventory();
  const message = await failureOf(
    Effect.runPromise(
      streamDdautoInventoryWithRequestGate(
        { onBatch: () => Effect.void },
        gate,
        null,
      ),
    ),
  );
  expect(message).toContain("TINYFISH_API_KEY is not set");
  expect(message).toContain("previous inventory is preserved");
  expect(requests).toEqual(["owner"]);
});

test.each([402, 503])(
  "DD Auto reports TinyFish's HTTP %d and has nothing to stop",
  async (status) => {
    const browser = hostedBrowser({
      create: () => new Response(`key-1 ${CDP}`, { status }),
    });
    const requests = mockInventory({ browser });
    const message = await failureOf(run());
    expect(message).toContain(
      `hosted browser: TinyFish answered HTTP ${status} to a new browser. No`,
    );
    expect(requests).toEqual(["owner"]);
    expect(browser.seen).toMatchObject({ creates: 1, stops: 0 });
  },
);

test("DD Auto clicks Cloudflare's box when the Glide app shows it", async () => {
  const browser = hostedBrowser({ clicksNeeded: 2 });
  mockInventory({ browser });
  expect((await run()).count).toBe(1);
  expect(browser.seen).toMatchObject({ clicks: 2, stops: 1 });
});

test.each([
  ["a check that stays", { clicksNeeded: 99 }, 3, "check on the Glide app"],
  [
    "a box on a lookalike host, which is never clicked",
    {
      clicksNeeded: 1,
      frameUrl: "https://challenges.cloudflare.com.evil.test/",
    },
    0,
    "check on the Glide app",
  ],
  ["an app that is down", { landing: 502 }, 0, "Glide app answered HTTP 502"],
  [
    "a lost browser",
    { evaluateError: new Error(`closed ${CDP}\nCall log: ${CDP}`) },
    0,
    "closed [browser address]",
  ],
] as const)(
  "DD Auto fails on %s and stops the browser",
  async (_name, options, clicks, expected) => {
    const browser = hostedBrowser(options);
    mockInventory({ browser });
    expect(await failureOf(run())).toContain(expected);
    expect(browser.seen).toMatchObject({ clicks, stops: 1 });
  },
);

test.each([
  [403, "application/json", "received 403"],
  [206, "application/json", "received 206"],
  [200, "text/html", "received 200"],
] as const)(
  "DD Auto refuses HTTP %d %s from Glide and stops the browser",
  async (status, type, expected) => {
    mockInventory({
      response: (body, kind) =>
        new Response(
          body,
          kind === "owner"
            ? { headers: { "content-type": "text/html" } }
            : { status, headers: { "content-type": type } },
        ),
    });
    expect(await failureOf(run())).toContain(expected);
    expect(hosted.seen.stops).toBe(1);
  },
);

test.each([
  ["undecodable UTF-8", () => new Uint8Array([0x7b, 0xff, 0x7d])],
  ["a body over 4 MiB", () => "x".repeat(4 * 1024 * 1024 + 1)],
])("DD Auto refuses %s from Glide", async (_name, body) => {
  mockInventory({
    response: (text, kind) =>
      new Response(kind === "snapshot" ? body() : text, {
        headers: {
          "content-type": kind === "owner" ? "text/html" : "application/json",
        },
      }),
  });
  await failureOf(run());
  expect(hosted.seen.stops).toBe(1);
});

test("DD Auto waits out Glide's HTTP 429 and stops the browser", async () => {
  mockInventory({
    response: (body, kind) =>
      kind === "owner"
        ? new Response(body, { headers: { "content-type": "text/html" } })
        : new Response("", { status: 429, headers: { "retry-after": "60" } }),
  });
  const exit = await Effect.runPromiseExit(
    Effect.tryPromise({ try: () => run(), catch: (cause) => cause }),
  );
  const failure = Exit.isFailure(exit) ? exit.cause : null;
  expect(
    failure?._tag === "Fail"
      ? ProviderChunkClock.deferralOf(failure.error)
      : null,
  ).not.toBeNull();
  expect(hosted.seen.stops).toBe(1);
});

test("DD Auto keeps a good read when TinyFish does not confirm the stop", async () => {
  const browser = hostedBrowser({ stops: [503, 503] });
  mockInventory({ browser });
  expect((await run()).count).toBe(1);
  expect(browser.seen.stops).toBe(2);
});

test("DD Auto stops the browser when its run is cancelled", async () => {
  const browser = hostedBrowser();
  mockInventory({ browser });
  const controller = new AbortController();
  const answered = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== DDAUTO_QUERY_URL) return answered(input, init);
      controller.abort();
      return new Promise<Response>(() => undefined);
    },
    { preconnect: originalFetch.preconnect },
  );
  const exit = await Effect.runPromiseExit(
    streamDdautoInventoryWithRequestGate(
      { onBatch: () => Effect.void },
      gate,
      browser.open,
    ),
    { signal: controller.signal },
  );
  expect(Exit.isInterrupted(exit)).toBe(true);
  expect(browser.seen.stops).toBe(1);
});
