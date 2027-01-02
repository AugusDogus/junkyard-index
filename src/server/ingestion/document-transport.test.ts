import { afterEach, expect, spyOn, test } from "bun:test";
import { Cause, Effect, Either, Exit, Option } from "effect";
import { readAlliedPage } from "./allied-client";
import { ALLIED_ORIGIN } from "./allied-html";
import { acquireBigdBrowser, fetchBigdPage } from "./bigd-client";
import { streamBigdInventory } from "./bigd-connector";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { Config, Database } from "./context";
import { BrowserProfiles } from "./browser-profiles";
import {
  BROWSER_REQUEST_TIMEOUT_MS,
  DocumentTransport,
  type BrowserDocumentMode,
  type BrowserDocumentPage,
  type BrowserRoutablePage,
  type InPageDocument,
  type InPageRequest,
  type BrowserRoute,
  type BrowserSessions,
  type LazyDocumentTransport,
} from "./document-transport";
import { BROWSER_PROVIDERS, type BrowserProvider } from "./browser-providers";
import { CITYMOTORS_BROWSER_REQUEST_TIMEOUT_MS } from "./citymotors-client";
import {
  CITYMOTORS_BROWSER_LANDING,
  streamCitymotorsInventory,
} from "./citymotors-connector";
import {
  citymotorsFixtureCatalog,
  citymotorsFixtureDetail,
  citymotorsFixturePost,
} from "./citymotors-test-fixtures";
import { CITYMOTORS_CATALOG } from "./citymotors-yard-metadata";
import { BrowserSessionError } from "./errors";
import { KernelApiError, KernelKeyMissing } from "./kernel-sessions";
import { fetchMichigantruckPage } from "./michigantruck-client";
import { streamMichigantruckInventory } from "./michigantruck-connector";
import {
  michigantruckTestOwnership,
  michigantruckTestPage,
  michigantruckTestRecord,
} from "./michigantruck-test-fixtures";
import {
  MICHIGANTRUCK_CATALOG,
  MICHIGANTRUCK_ORIGIN,
} from "./michigantruck-yard-metadata";
import {
  fetchNorthwestPage,
  NORTHWEST_BROWSER_LANDING,
} from "./northwest-client";
import { streamNorthwestInventory } from "./northwest-connector";
import { northwestNavigationChallenge } from "./northwest-test-fixtures";
import {
  NORTHWEST_MAKES,
  NORTHWEST_ORIGIN,
  NORTHWEST_ROOT,
} from "./northwest-yard-metadata";
import {
  ProviderCapacityDeferred,
  ProviderChunkClock,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import { HostReservation, withProviderHostLease } from "./provider-host-slot";
import { runWithQueuedHost } from "./provider-host-test-support";
import type { ProviderRequestGate } from "./provider-http-client";
import { fetchSix03Page } from "./six03-client";
import { streamSix03Inventory } from "./six03-connector";
import { SIX03_CATALOG, SIX03_CONTACT } from "./six03-yard-metadata";
import { acquireUpullitDavieSession } from "./upullit-davie-browser-session";
import { acquireVanderHaagsSession } from "./vanderhaags-browser-session";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const direct: ProviderRequestGate = (request) => request;
const html = "<!doctype html><html><body>Native</body></html>";

interface Hop {
  status: number;
  url: string;
  headers: Record<string, string>;
  body?: string;
}
interface Request {
  redirectedFrom(): Request | null;
  response(): Promise<Navigation | null>;
}
interface Navigation {
  status(): number;
  url(): string;
  headersArray(): Promise<{ name: string; value: string }[]>;
  body(): Promise<Buffer>;
  request(): Request;
}

/** A Playwright navigation response whose request followed `redirects` first. */
function navigation(final: Hop, redirects: Hop[] = []): Navigation {
  let from: Request | null = null;
  const respond = (hop: Hop): Navigation => {
    const previous = from;
    const request: Request = {
      redirectedFrom: () => previous,
      response: async () => response,
    };
    const response: Navigation = { ...stub(hop), request: () => request };
    from = request;
    return response;
  };
  redirects.forEach(respond);
  return respond(final);
}
const stub = (hop: Hop) => ({
  status: () => hop.status,
  url: () => hop.url,
  headersArray: async () =>
    Object.entries(hop.headers).map(([name, value]) => ({ name, value })),
  body: async () => Buffer.from(hop.body ?? ""),
});

function fakePage(
  mode: BrowserDocumentMode,
  navigate: (url: string) => Navigation | null,
  requestTimeoutMs?: number,
) {
  let current = "about:blank";
  const log: string[] = [];
  const page: BrowserDocumentPage = {
    url: () => current,
    goto: async (url) => {
      log.push("goto " + url);
      current = url;
      return navigate(url);
    },
    // Runs the serialized in-page function against the mocked global fetch.
    cancel: async (run, key) => run(key),
    evaluate: async (run, request) => {
      log.push("fetch " + request.url);
      timeouts.push(request.timeoutMs);
      return run(request);
    },
  };
  const timeouts: number[] = [];
  return {
    transport: DocumentTransport.browser(page, mode, requestTimeoutMs),
    log,
    timeouts,
  };
}

const ok = (url: string, headers = { "content-type": "text/html" }) =>
  navigation({ status: 200, url, headers, body: html });

test("navigation mode returns the native status, URL, headers and raw bytes", async () => {
  const url = "https://bigdsalvage.com/contact/";
  const { transport } = fakePage("navigation", ok);
  const response = await transport(url, {
    signal: AbortSignal.timeout(1000),
    headers: { Accept: "text/html" },
  });
  expect(response.status).toBe(200);
  expect(response.url).toBe(url);
  expect(response.redirected).toBe(false);
  expect(response.headers.get("content-type")).toBe("text/html");
  expect(await new Response(response.body).text()).toBe(html);
});

test("navigation mode loads every document by navigation, even on the same origin", async () => {
  const { transport, log } = fakePage("navigation", ok);
  await Effect.runPromise(
    fetchBigdPage("/", { cookie: null }, direct, transport),
  );
  await Effect.runPromise(
    fetchBigdPage("/inventory/", { cookie: null }, direct, transport),
  );
  expect(log).toEqual([
    "goto https://bigdsalvage.com/",
    "goto https://bigdsalvage.com/inventory/",
  ]);
});

test("navigation mode reports a redirect as its first hop so the client refuses it", async () => {
  const { transport } = fakePage("navigation", (url) =>
    navigation(
      {
        status: 200,
        url: "https://bigdsalvage.com/",
        headers: { "content-type": "text/html" },
        body: html,
      },
      [{ status: 301, url, headers: { location: "https://bigdsalvage.com/" } }],
    ),
  );
  const response = await transport("https://bigdsalvage.com/contact/", {
    signal: AbortSignal.timeout(1000),
    headers: {},
  });
  expect(response).toMatchObject({
    status: 301,
    redirected: true,
    url: "https://bigdsalvage.com/",
    body: null,
  });
  await expect(
    Effect.runPromise(
      fetchBigdPage("/contact/", { cookie: null }, direct, transport),
    ),
  ).rejects.toThrow("received 301");
});

test.each([
  [
    "Cloudflare challenge",
    {
      status: 403,
      headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
    },
    "received 403",
  ],
  [
    "foreign MIME",
    { status: 200, headers: { "content-type": "application/json" } },
    "received 200",
  ],
] as const)(
  "the Big D client refuses a browser %s",
  async (_name, hop, message) => {
    const { transport } = fakePage("navigation", (url) =>
      navigation({ ...hop, url, body: html }),
    );
    await expect(
      Effect.runPromise(
        fetchBigdPage("/inventory/", { cookie: null }, direct, transport),
      ),
    ).rejects.toThrow(message);
  },
);

const MICHIGANTRUCK_CONTACT = MICHIGANTRUCK_ORIGIN + "/contact/";

test.each([
  [
    "Cloudflare challenge",
    {
      status: 403,
      headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
    },
    "received 403",
  ],
  [
    "partial response",
    {
      status: 200,
      headers: { "content-type": "text/html", "content-range": "bytes 0-9/99" },
    },
    "received 200",
  ],
  [
    "foreign MIME",
    { status: 200, headers: { "content-type": "application/json" } },
    "Expected native HTML content type",
  ],
] as const)(
  "the Michigan Truck client refuses a browser %s",
  async (_name, hop, message) => {
    const { transport } = fakePage("navigation", (url) =>
      navigation({ ...hop, url, body: html }),
    );
    await expect(
      Effect.runPromise(
        fetchMichigantruckPage(MICHIGANTRUCK_CONTACT, direct, transport),
      ),
    ).rejects.toThrow(message);
  },
);

test("the Michigan Truck client refuses a redirected browser navigation", async () => {
  const { transport } = fakePage("navigation", (url) =>
    navigation(
      {
        status: 200,
        url: MICHIGANTRUCK_ORIGIN + "/",
        headers: { "content-type": "text/html" },
        body: html,
      },
      [{ status: 301, url, headers: { location: MICHIGANTRUCK_ORIGIN + "/" } }],
    ),
  );
  await expect(
    Effect.runPromise(
      fetchMichigantruckPage(MICHIGANTRUCK_CONTACT, direct, transport),
    ),
  ).rejects.toThrow("received 301");
});

test("the Michigan Truck client reads the exact browser body", async () => {
  const { transport, log } = fakePage("navigation", ok);
  expect(
    await Effect.runPromise(
      fetchMichigantruckPage(MICHIGANTRUCK_CONTACT, direct, transport),
    ),
  ).toBe(html);
  expect(log).toEqual(["goto " + MICHIGANTRUCK_CONTACT]);
});

test("navigation without a document response fails closed", async () => {
  const { transport } = fakePage("navigation", () => null);
  await expect(
    transport("https://bigdsalvage.com/", {
      signal: AbortSignal.timeout(1000),
      headers: {},
    }),
  ).rejects.toThrow("returned no document response");
});

test("fetch mode navigates to a new origin once, then uses unredirected same-origin fetch", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return new Response(html, { headers: { "content-type": "text/html" } });
      },
      { preconnect: originalFetch.preconnect },
    ),
  );
  const { transport, log } = fakePage("fetch", ok);
  expect(
    await Effect.runPromise(fetchSix03Page(SIX03_CONTACT, direct, transport)),
  ).toBe(html);
  expect(
    await Effect.runPromise(fetchSix03Page(SIX03_CATALOG, direct, transport)),
  ).toBe(html);
  expect(log).toEqual(["goto " + SIX03_CONTACT, "fetch " + SIX03_CATALOG]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.init).toMatchObject({
    redirect: "manual",
    credentials: "same-origin",
    headers: {
      Accept: BrowserProfiles.documentHeaders(BrowserProfiles.current()).Accept,
    },
  });
});

test.each([
  [
    "redirect",
    () =>
      new Response(null, {
        status: 302,
        headers: {
          location: "https://example.com/",
          "content-type": "text/html",
        },
      }),
    "received 302",
  ],
  [
    "challenge",
    () =>
      new Response("blocked", {
        status: 403,
        headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
      }),
    "received 403",
  ],
  [
    "foreign MIME",
    () =>
      new Response("{}", { headers: { "content-type": "application/json" } }),
    "received 200",
  ],
  [
    "partial range",
    () =>
      new Response(html, {
        headers: {
          "content-type": "text/html",
          "content-range": "bytes 0-4/20",
        },
      }),
    "received 200",
  ],
] as const)(
  "the Six03 client refuses an in-page fetch %s",
  async (_name, response, message) => {
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(async () => response(), {
        preconnect: originalFetch.preconnect,
      }),
    );
    const { transport } = fakePage("fetch", ok);
    await Effect.runPromise(fetchSix03Page(SIX03_CONTACT, direct, transport));
    await expect(
      Effect.runPromise(fetchSix03Page(SIX03_CATALOG, direct, transport)),
    ).rejects.toThrow(message);
  },
);

test("fetch-after mode lands on its URL once, then reads every document, the first included, by in-page fetch", async () => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        new Response(html, { headers: { "content-type": "text/html" } }),
      { preconnect: originalFetch.preconnect },
    ),
  );
  const landing = "https://603autosalvage.com/cdn-cgi/trace";
  const { transport, log, timeouts } = fakePage(
    { fetchAfter: landing },
    (url) => navigation({ status: 200, url, headers: {} }),
    45_000,
  );
  expect(
    await Effect.runPromise(fetchSix03Page(SIX03_CONTACT, direct, transport)),
  ).toBe(html);
  expect(
    await Effect.runPromise(fetchSix03Page(SIX03_CATALOG, direct, transport)),
  ).toBe(html);
  expect(log).toEqual([
    "goto " + landing,
    "fetch " + SIX03_CONTACT,
    "fetch " + SIX03_CATALOG,
  ]);
  expect(timeouts).toEqual([45_000, 45_000]);
});

test("fetch-after mode refuses a landing on another origin without a request", async () => {
  const { transport, log } = fakePage(
    { fetchAfter: "https://example.com/cdn-cgi/trace" },
    ok,
  );
  await expect(
    transport(SIX03_CONTACT, {
      signal: new AbortController().signal,
      headers: {},
    }),
  ).rejects.toThrow("is not on https://603autosalvage.com");
  expect(log).toEqual([]);
});

test("a browser transport without its own timeout keeps the browser default", async () => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        new Response(html, { headers: { "content-type": "text/html" } }),
      { preconnect: originalFetch.preconnect },
    ),
  );
  const { transport, timeouts } = fakePage("fetch", ok);
  await Effect.runPromise(fetchSix03Page(SIX03_CONTACT, direct, transport));
  await Effect.runPromise(fetchSix03Page(SIX03_CATALOG, direct, transport));
  expect(timeouts).toEqual([BROWSER_REQUEST_TIMEOUT_MS]);
});

test("an aborted request settles without waiting for the browser", async () => {
  const page: BrowserDocumentPage = {
    url: () => "about:blank",
    goto: () => new Promise(() => {}),
    cancel: async (run, key) => run(key),
    evaluate: () => new Promise(() => {}),
  };
  const lifetime = new AbortController();
  const pending = DocumentTransport.browser(page, "navigation")(
    "https://bigdsalvage.com/",
    { signal: lifetime.signal, headers: {} },
  );
  lifetime.abort(new Error("chunk deadline"));
  await expect(pending).rejects.toThrow("chunk deadline");
});

test("navigation keeps repeated response headers as separate values", async () => {
  const page: BrowserDocumentPage = {
    url: () => "about:blank",
    goto: async (url) => ({
      ...ok(url),
      headersArray: async () => [
        { name: "content-type", value: "text/html" },
        { name: "set-cookie", value: "a=1; Path=/" },
        { name: "set-cookie", value: "b=2; Path=/" },
      ],
    }),
    cancel: async (run, key) => run(key),
    evaluate: () => Promise.reject(new Error("unexpected in-page fetch")),
  };
  const response = await DocumentTransport.browser(page, "navigation")(
    "https://bigdsalvage.com/",
    { signal: AbortSignal.timeout(1000), headers: {} },
  );
  expect(response.headers.getSetCookie()).toEqual([
    "a=1; Path=/",
    "b=2; Path=/",
  ]);
});

test("in-page fetch carries exact body bytes, so the client still refuses invalid UTF-8", async () => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        new Response(new Uint8Array([0x3c, 0xff, 0x3e]), {
          headers: { "content-type": "text/html" },
        }),
      { preconnect: originalFetch.preconnect },
    ),
  );
  const { transport } = fakePage("fetch", ok);
  await Effect.runPromise(fetchSix03Page(SIX03_CONTACT, direct, transport));
  await expect(
    Effect.runPromise(fetchSix03Page(SIX03_CATALOG, direct, transport)),
  ).rejects.toThrow("utf-8");
});

interface RoutedRequest {
  type: string;
  url?: string;
  navigation?: boolean;
  subframe?: boolean;
}

/** A routable page that reports what its route handler does with each
 * request, including the in-page fetch it sends while reading a document. */
function routedPage() {
  const routes: string[] = [];
  let handler: ((route: BrowserRoute) => Promise<void>) | null = null;
  const send = async ({
    type,
    url = NORTHWEST_ORIGIN + "/wp-content/plugins/urg/app.js",
    navigation = false,
    subframe = false,
  }: RoutedRequest) => {
    let outcome = "unrouted";
    await handler?.({
      request: () => ({
        resourceType: () => type,
        url: () => url,
        isNavigationRequest: () => navigation,
        frame: () => ({ parentFrame: () => (subframe ? {} : null) }),
      }),
      abort: async () => {
        outcome = "abort";
      },
      continue: async () => {
        outcome = "continue";
      },
    });
    return outcome;
  };
  let read = "unread";
  const cancelled: string[] = [];
  // One evaluate serves both in-page functions, as Playwright's does.
  function evaluate(
    run: (request: InPageRequest) => Promise<InPageDocument>,
    request: InPageRequest,
  ): Promise<InPageDocument>;
  function evaluate(run: (key: string) => void, key: string): Promise<void>;
  async function evaluate(
    _run: unknown,
    request: InPageRequest | string,
  ): Promise<InPageDocument | void> {
    if (typeof request === "string") {
      cancelled.push(request);
      return;
    }
    read = await send({ type: "fetch", url: request.url });
    return {
      status: 200,
      url: request.url,
      redirected: false,
      headers: [],
      body: null,
    };
  }
  const page: BrowserRoutablePage = {
    url: () => "about:blank",
    goto: async () => null,
    evaluate,
    route: async (url, route) => {
      routes.push(url);
      handler = route;
    },
  };
  return { page, routes, send, read: () => read, cancelled };
}

test("a prepared page that keeps page subresources routes every request and drops only rendering ones", async () => {
  const { page, routes, send } = routedPage();
  await DocumentTransport.preparePage(page, "page");
  // Playwright disables the HTTP cache while any route is on, so routing
  // every URL is what keeps repeated navigations off the browser cache.
  expect(routes).toEqual(["**/*"]);
  const outcomes: Record<string, string> = {};
  for (const type of [
    "document",
    "script",
    "stylesheet",
    "xhr",
    "fetch",
    "image",
    "media",
    "font",
  ])
    outcomes[type] = await send({ type, navigation: type === "document" });
  expect(outcomes).toEqual({
    document: "continue",
    script: "continue",
    stylesheet: "continue",
    xhr: "continue",
    fetch: "continue",
    image: "abort",
    media: "abort",
    font: "abort",
  });
});

test("a prepared page without subresources loads only the transport's documents and Cloudflare's edge resources", async () => {
  const { page, routes, send, read } = routedPage();
  const prepared = await DocumentTransport.preparePage(page, "none");
  expect(routes).toEqual(["**/*"]);
  expect({
    navigation: await send({
      type: "document",
      url: NORTHWEST_ROOT,
      navigation: true,
    }),
    frame: await send({
      type: "document",
      url: NORTHWEST_ORIGIN + "/embed/",
      navigation: true,
      subframe: true,
    }),
    script: await send({ type: "script" }),
    stylesheet: await send({ type: "stylesheet" }),
    xhr: await send({
      type: "xhr",
      url: NORTHWEST_ORIGIN + "/wp-admin/admin-ajax.php",
    }),
    pageFetch: await send({ type: "fetch", url: NORTHWEST_MAKES }),
    image: await send({ type: "image" }),
    challenge: await send({
      type: "script",
      url: NORTHWEST_ORIGIN + "/cdn-cgi/challenge-platform/scripts/jsd/main.js",
    }),
  }).toEqual({
    navigation: "continue",
    frame: "abort",
    script: "abort",
    stylesheet: "abort",
    xhr: "abort",
    pageFetch: "abort",
    image: "abort",
    challenge: "continue",
  });
  // The transport's own in-page fetch loads while it reads, and only then.
  await prepared.evaluate(() => Promise.reject(new Error("not run")), {
    url: NORTHWEST_MAKES,
    accept: "text/html",
    timeoutMs: 1000,
    maximumBytes: 1,
    abortKey: "read-1",
  });
  expect(read()).toBe("continue");
  expect(await send({ type: "fetch", url: NORTHWEST_MAKES })).toBe("abort");
});

test("aborting a request aborts its in-page fetch instead of leaving it to the browser's timeout", async () => {
  let inPage: AbortSignal | undefined;
  let started: () => void = () => {};
  const fetching = new Promise<void>((resolve) => {
    started = resolve;
  });
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        inPage = init?.signal ?? undefined;
        started();
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          ),
        );
      },
      { preconnect: originalFetch.preconnect },
    ),
  );
  const { transport } = fakePage(
    { fetchAfter: new URL(SIX03_CATALOG).origin + "/cdn-cgi/trace" },
    ok,
  );
  const lifetime = new AbortController();
  const pending = transport(SIX03_CATALOG, {
    signal: lifetime.signal,
    headers: { Accept: "text/html" },
  });
  await fetching;
  expect(inPage?.aborted).toBe(false);
  lifetime.abort(new Error("request budget"));
  await expect(pending).rejects.toThrow("request budget");
  expect(inPage?.aborted).toBe(true);
});

test("a prepared page cancels an in-page read through the page's own evaluate", async () => {
  const { page, cancelled } = routedPage();
  const prepared = await DocumentTransport.preparePage(page, "none");
  await prepared.cancel(() => {}, "read-2");
  expect(cancelled).toEqual(["read-2"]);
});

const busy = new ProviderTurnDeferred({
  host: "Hyperbrowser session for test",
  stage: "wait",
  elapsedMs: 0,
  queuedMs: 0,
});

/** Remote sessions that record every lifecycle call, including the session
 * lease, which `lease` replaces. */
function fakeSessions(
  page: BrowserDocumentPage,
  connectFailure: Error | null = null,
  options: {
    provider?: BrowserProvider;
    lease?: BrowserSessions["lease"];
    createFailure?: Error;
  } = {},
) {
  const events: string[] = [];
  let created = 0;
  const sessions: BrowserSessions = {
    provider: options.provider ?? "hyperbrowser",
    lease:
      options.lease ??
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push("lease");
        }),
        () =>
          Effect.sync(() => {
            events.push("release");
          }),
      ),
    create: async () => {
      if (options.createFailure) throw options.createFailure;
      created++;
      events.push("create s" + created);
      return { id: "s" + created, wsEndpoint: "wss://browser/" + created };
    },
    stop: async (id) => {
      events.push("stop " + id);
    },
    connect: async () => {
      if (connectFailure) throw connectFailure;
      events.push("connect");
      return {
        page,
        close: async () => {
          events.push("disconnect");
        },
      };
    },
  };
  return { sessions, events };
}

const servingPage = (
  respond: (url: string) => Navigation | null = ok,
): BrowserDocumentPage => {
  let current = "about:blank";
  return {
    url: () => current,
    goto: async (url) => {
      current = url;
      return respond(url);
    },
    cancel: async (run, key) => run(key),
    evaluate: () => Promise.reject(new Error("unexpected in-page fetch")),
  };
};
/** A session's whole life: the lease is taken before the session is created
 * and released after it stops. */
const lifecycle = [
  "lease",
  "create s1",
  "connect",
  "disconnect",
  "stop s1",
  "release",
];
const refused = (url: string) =>
  navigation({ status: 403, url, headers: { "content-type": "text/html" } });

test("a browser transport opens no session until its first request", async () => {
  const { sessions, events } = fakeSessions(servingPage());
  await Effect.runPromise(Effect.scoped(acquireBigdBrowser(sessions)));
  expect(events).toEqual([]);
});

test("a browser transport opens one session on first use, reuses it, and stops it with the scope", async () => {
  const { sessions, events } = fakeSessions(servingPage());
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const transport = yield* acquireBigdBrowser(sessions);
        for (const path of ["/", "/inventory/"] as const)
          yield* transport.open.pipe(
            Effect.flatMap((documents) =>
              fetchBigdPage(path, { cookie: null }, direct, documents),
            ),
          );
        expect(events).toEqual(["lease", "create s1", "connect"]);
      }),
    ),
  );
  expect(events).toEqual(lifecycle);
});

test("a refused request still stops the session", async () => {
  const { sessions, events } = fakeSessions(servingPage(refused));
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const transport = yield* acquireBigdBrowser(sessions);
        yield* transport.open.pipe(
          Effect.flatMap((documents) =>
            fetchBigdPage("/inventory/", { cookie: null }, direct, documents),
          ),
        );
      }),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(events).toEqual(lifecycle);
});

test("an interrupted request still stops the session", async () => {
  const { sessions, events } = fakeSessions({
    url: () => "about:blank",
    goto: () => new Promise(() => {}),
    cancel: async (run, key) => run(key),
    evaluate: () => new Promise(() => {}),
  });
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const transport = yield* acquireBigdBrowser(sessions);
        yield* transport.open.pipe(
          Effect.flatMap((documents) =>
            fetchBigdPage("/", { cookie: null }, direct, documents),
          ),
        );
      }),
    ).pipe(Effect.timeout("50 millis")),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(events).toEqual(lifecycle);
});

test("a failed browser connection still stops the created session", async () => {
  const failure = new Error("CDP connect timed out");
  const { sessions, events } = fakeSessions(servingPage(), failure);
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      acquireBigdBrowser(sessions).pipe(
        Effect.flatMap((transport) => transport.open),
      ),
    ),
  );
  expect(exit).toEqual(
    Exit.fail(new BrowserSessionError({ phase: "open", cause: failure })),
  );
  expect(events).toEqual(["lease", "create s1", "stop s1", "release"]);
});

test("a failed browser connection stops its session before the next use creates another", async () => {
  const failure = new Error("CDP connect timed out");
  const { sessions, events } = fakeSessions(servingPage());
  let failures = 1;
  const flaky: BrowserSessions = {
    ...sessions,
    connect: (wsEndpoint) =>
      failures-- > 0 ? Promise.reject(failure) : sessions.connect(wsEndpoint),
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const transport = yield* acquireBigdBrowser(flaky);
        expect(yield* Effect.either(transport.open)).toEqual(
          Either.left(
            new BrowserSessionError({ phase: "open", cause: failure }),
          ),
        );
        // Stopped now, not when the chunk ends, so it stops billing and the
        // retry's session is the only one open against the plan's limit.
        expect(events).toEqual(["lease", "create s1", "stop s1"]);
        yield* transport.open;
        expect(events.slice(3)).toEqual(["create s2", "connect"]);
      }),
    ),
  );
  expect(events.slice(5)).toEqual(["disconnect", "stop s2", "release"]);
});

const config = {
  betterStackHeartbeatUrl: undefined,
  hyperbrowserApiKey: "",
  kernelApiKey: undefined,
};
/** The chunks below open the fake sessions they are given, so their Kernel
 * meter never reads this empty database. */
const services = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(Config, config),
    Effect.provideService(Database, drizzle(createClient({ url: ":memory:" }))),
  );
const ignore = () => Effect.void;

test.each([
  [
    "Big D with an invalid budget",
    (sessions: BrowserSessions) =>
      streamBigdInventory({ maxPages: 5, onBatch: ignore }, sessions).pipe(
        Effect.asVoid,
      ),
  ],
  [
    "Northwest with an invalid budget",
    (sessions: BrowserSessions) =>
      streamNorthwestInventory({ maxPages: 9, onBatch: ignore }, sessions).pipe(
        Effect.asVoid,
      ),
  ],
  [
    "603 with an invalid budget",
    (sessions: BrowserSessions) =>
      streamSix03Inventory({ maxPages: 9, onBatch: ignore }, sessions).pipe(
        Effect.asVoid,
      ),
  ],
  [
    "Michigan Truck with an invalid budget",
    (sessions: BrowserSessions) =>
      streamMichigantruckInventory(
        { maxPages: 26, onBatch: ignore },
        sessions,
      ).pipe(Effect.asVoid),
  ],
] as const)("%s opens no session", async (_name, run) => {
  const { sessions, events } = fakeSessions(servingPage());
  const exit = await Effect.runPromiseExit(run(sessions).pipe(services));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(events).toEqual([]);
});

test("603 with a complete checkpoint opens no session", async () => {
  const { sessions, events } = fakeSessions(servingPage());
  const result = await Effect.runPromise(
    streamSix03Inventory(
      {
        startCursor: { source: "six03", version: 1, phase: "complete" },
        onBatch: ignore,
      },
      sessions,
    ).pipe(services),
  );
  expect(result.status).toBe("complete");
  expect(events).toEqual([]);
});

test("a City Motors chunk lands on Cloudflare's edge once, then reads every document by in-page fetch in one session", async () => {
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      const body =
        url === CITYMOTORS_CATALOG
          ? citymotorsFixtureCatalog()
          : url === citymotorsFixturePost.url
            ? citymotorsFixtureDetail()
            : null;
      if (body === null) throw new Error("Unexpected City Motors read " + url);
      return new Response(body, { headers: { "content-type": "text/html" } });
    },
    { preconnect: originalFetch.preconnect },
  );
  let current = "about:blank";
  const log: string[] = [];
  const page: BrowserDocumentPage = {
    url: () => current,
    goto: async (url) => {
      log.push("goto " + url);
      current = url;
      return navigation({ status: 200, url, headers: {} });
    },
    cancel: async (run, key) => run(key),
    evaluate: async (run, request) => {
      log.push(`fetch ${request.url} ${request.timeoutMs}`);
      return run(request);
    },
  };
  const { sessions, events } = fakeSessions(page);
  const result = await Effect.runPromise(
    streamCitymotorsInventory({ maxPages: 2, onBatch: ignore }, sessions).pipe(
      services,
    ),
  );
  expect(result).toMatchObject({ status: "paused", pagesProcessed: 2 });
  expect(log).toEqual([
    "goto " + CITYMOTORS_BROWSER_LANDING,
    `fetch ${CITYMOTORS_CATALOG} ${CITYMOTORS_BROWSER_REQUEST_TIMEOUT_MS}`,
    `fetch ${citymotorsFixturePost.url} ${CITYMOTORS_BROWSER_REQUEST_TIMEOUT_MS}`,
  ]);
  expect(events).toEqual(lifecycle);
});

test("City Motors with a complete checkpoint opens no session", async () => {
  const { sessions, events } = fakeSessions(servingPage());
  const result = await Effect.runPromise(
    streamCitymotorsInventory(
      {
        startCursor: { source: "citymotors", version: 1, phase: "complete" },
        onBatch: ignore,
      },
      sessions,
    ).pipe(services),
  );
  expect(result.status).toBe("complete");
  expect(events).toEqual([]);
});

test("Michigan Truck with a complete checkpoint opens no session", async () => {
  const { sessions, events } = fakeSessions(servingPage());
  const result = await Effect.runPromise(
    streamMichigantruckInventory(
      {
        startCursor: { source: "michigantruck", phase: "complete" },
        onBatch: ignore,
      },
      sessions,
    ).pipe(services),
  );
  expect(result.status).toBe("complete");
  expect(events).toEqual([]);
});

test("a Michigan Truck chunk loads every document by navigation in one session, never by native fetch", async () => {
  globalThis.fetch = Object.assign(
    async () => {
      throw new Error("Michigan Truck sent a native request");
    },
    { preconnect: originalFetch.preconnect },
  );
  const rows = Array.from({ length: 50 }, (_, index) =>
    michigantruckTestRecord(index + 1),
  );
  const bodies = new Map([
    [
      MICHIGANTRUCK_CONTACT,
      `<html><body>${michigantruckTestOwnership}</body></html>`,
    ],
    [MICHIGANTRUCK_CATALOG, michigantruckTestPage(rows, 1)],
  ]);
  const loaded: string[] = [];
  const { sessions, events } = fakeSessions(
    servingPage((url) => {
      loaded.push(url);
      const body = bodies.get(url);
      return body === undefined
        ? null
        : navigation({
            status: 200,
            url,
            headers: { "content-type": "text/html" },
            body,
          });
    }),
  );
  let emitted = 0;
  const result = await Effect.runPromise(
    streamMichigantruckInventory(
      {
        onBatch: (batch) =>
          Effect.sync(() => {
            emitted += batch.length;
          }),
      },
      sessions,
    ).pipe(services),
  );
  expect(result).toMatchObject({ status: "paused", pagesProcessed: 1 });
  expect(emitted).toBe(25);
  expect(loaded).toEqual([MICHIGANTRUCK_CONTACT, MICHIGANTRUCK_CATALOG]);
  expect(events).toEqual(lifecycle);
});

test("a Michigan Truck chunk whose first document is refused stops its session", async () => {
  const { sessions, events } = fakeSessions(servingPage(refused));
  await expect(
    Effect.runPromise(
      streamMichigantruckInventory({ onBatch: ignore }, sessions).pipe(
        services,
      ),
    ),
  ).rejects.toThrow("received 403");
  expect(events).toEqual(lifecycle);
});

test("a Northwest chunk whose first document is refused stops its session", async () => {
  const { sessions, events } = fakeSessions(servingPage(refused));
  const exit = await Effect.runPromiseExit(
    streamNorthwestInventory({ onBatch: ignore }, sessions).pipe(services),
  );
  expect(exit).toMatchObject({
    _tag: "Failure",
    cause: { error: { operation: NORTHWEST_ROOT } },
  });
  expect(events).toEqual(lifecycle);
});

test.each([
  [
    "Big D",
    (sessions: BrowserSessions) =>
      streamBigdInventory({ onBatch: ignore }, sessions).pipe(Effect.asVoid),
  ],
  [
    "Northwest",
    (sessions: BrowserSessions) =>
      streamNorthwestInventory({ onBatch: ignore }, sessions).pipe(
        Effect.asVoid,
      ),
  ],
  [
    "603",
    (sessions: BrowserSessions) =>
      streamSix03Inventory({ onBatch: ignore }, sessions).pipe(Effect.asVoid),
  ],
  [
    "Michigan Truck",
    (sessions: BrowserSessions) =>
      streamMichigantruckInventory({ onBatch: ignore }, sessions).pipe(
        Effect.asVoid,
      ),
  ],
] as const)(
  "%s defers its chunk while the session lease is busy, without a session or request",
  async (_name, run) => {
    const { sessions, events } = fakeSessions(servingPage(), null, {
      lease: Effect.fail(busy),
    });
    const failure = await Effect.runPromise(run(sessions).pipe(services)).catch(
      (error: unknown) => error,
    );
    expect(ProviderChunkClock.deferralOf(failure)).toBe(busy);
    expect(events).toEqual([]);
  },
);

test("the plan's concurrent session refusal defers the chunk and releases the lease", async () => {
  // As @hyperbrowser/sdk 0.83 throws it.
  const refusal = Object.assign(
    new Error(
      "[Hyperbrowser]: Maximum number of active sessions (1) reached. Please close some sessions before creating new ones.",
    ),
    { name: "HyperbrowserError", statusCode: 429 },
  );
  const { sessions, events } = fakeSessions(servingPage(), null, {
    createFailure: refusal,
  });
  const failure = await Effect.runPromise(
    streamSix03Inventory({ onBatch: ignore }, sessions).pipe(services),
  ).catch((error: unknown) => error);
  expect(ProviderChunkClock.deferralOf(failure)).toBeInstanceOf(
    ProviderCapacityDeferred,
  );
  expect(events).toEqual(["lease", "release"]);
});

test("Northwest takes the session lease before its URG turn and opens the session inside it", async () => {
  // A real lease, which refuses to wait inside a held shared host turn.
  const { sessions, events } = fakeSessions(servingPage(refused), null, {
    lease: withProviderHostLease(
      {
        key: "hyperbrowser:northwest",
        label: "Hyperbrowser session for northwest",
        leaseMs: 11 * 60_000,
        waitMs: 60_000,
        pollMs: 1000,
      },
      {
        reserve: async () => {
          events.push("lease");
          return HostReservation.granted;
        },
        release: async () => {
          events.push("release");
          return true;
        },
        cancel: async () => true,
      },
    ).pipe(
      Effect.mapError(
        (cause) => new BrowserSessionError({ phase: "lease", cause }),
      ),
    ),
  });
  const run = await runWithQueuedHost(
    streamNorthwestInventory({ onBatch: ignore }, sessions).pipe(services),
    { turnWaitMs: 60_000 },
  );
  // The refused root fails the chunk after one URG turn, not the lease.
  expect(Either.isLeft(run.result) && run.result.left).toMatchObject({
    operation: NORTHWEST_ROOT,
  });
  expect(run.turns).toHaveLength(1);
  expect(events).toEqual(lifecycle);
}, 60_000);

const northwestEnvelope = (content: string) =>
  `<!doctype html><html><head><script>var urgid = 'AK01'; var iisHomeUrl = 'northwestautoparts.com';</script></head><body>${content}<footer>Northwest Auto Parts 5700 Camelot Drive Anchorage, AK 99504 907-333-6531</footer></body></html>`;
const northwestDirectory = (controls: [path: string, label: string][]) =>
  northwestEnvelope(
    controls
      .map(
        ([path, label]) =>
          `<a class="iis-center-block" href="${NORTHWEST_ORIGIN + path}">${label} <span class="badge">200</span></a>`,
      )
      .join(""),
  );
/** The root, the make directory and one make's model menu. */
const northwestDocuments: Readonly<Record<string, string>> = {
  [NORTHWEST_ROOT]: northwestEnvelope(`<a href="${NORTHWEST_MAKES}">Parts</a>`),
  [NORTHWEST_MAKES]: northwestDirectory([["/parts/ACURA", "ACURA"]]),
  [NORTHWEST_ORIGIN + "/parts/ACURA"]: northwestDirectory([
    ["/parts/ACURA/MDX/", "MDX"],
    ["/parts/ACURA/RDX/", "RDX"],
  ]),
};

test("a Northwest chunk reads all its pages in one URG turn, so its session never waits in the URG queue", async () => {
  // In-page fetches reach this through the simulated queue's passthrough.
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = northwestDocuments[url];
      if (body === undefined) throw new Error("Unexpected request " + url);
      return new Response(body, {
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  let current = "about:blank";
  const page: BrowserDocumentPage = {
    url: () => current,
    goto: async (url) => {
      current = url;
      return navigation({
        status: 200,
        url,
        headers: { "content-type": "text/html" },
        body: northwestDocuments[url] ?? "",
      });
    },
    cancel: async (run, key) => run(key),
    evaluate: (run, request) => run(request),
  };
  const { sessions, events } = fakeSessions(page);
  const run = await runWithQueuedHost(
    streamNorthwestInventory({ maxPages: 3, onBatch: ignore }, sessions).pipe(
      services,
    ),
    // Every turn waits a minute, as under 07:00 URG contention.
    { turnWaitMs: 60_000 },
  );
  expect(Either.isRight(run.result) && run.result.right).toMatchObject({
    status: "paused",
    pagesProcessed: 3,
  });
  expect(run.turns).toHaveLength(1);
  expect(events).toEqual(lifecycle);
}, 60_000);

test("a Northwest chunk lands on Cloudflare's edge and reads every page by in-page fetch, since its navigations are challenged", async () => {
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = northwestDocuments[url];
      if (body === undefined) throw new Error("Unexpected request " + url);
      return new Response(body, {
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const landing = NORTHWEST_BROWSER_LANDING;
  const navigated: string[] = [];
  const { sessions, events } = fakeSessions({
    ...servingPage((url) => {
      navigated.push(url);
      if (url === landing)
        return navigation({
          status: 200,
          url,
          headers: { "content-type": "text/plain" },
        });
      const { restart, challenge } = northwestNavigationChallenge(url);
      return navigation(challenge, [restart]);
    }),
    evaluate: (run, request) => run(request),
  });
  const result = await Effect.runPromise(
    streamNorthwestInventory({ maxPages: 3, onBatch: ignore }, sessions).pipe(
      services,
    ),
  );
  expect(result).toMatchObject({ status: "paused", pagesProcessed: 3 });
  expect(navigated).toEqual([landing]);
  expect(events).toEqual(lifecycle);
});

test("Northwest opens its transport inside the request gate and keeps open deferrals as they are", async () => {
  const order: string[] = [];
  const gate: ProviderRequestGate = (request) =>
    Effect.sync(() => order.push("gate")).pipe(
      Effect.andThen(request),
      Effect.ensuring(Effect.sync(() => order.push("gate end"))),
    );
  const { transport } = fakePage("fetch", ok);
  const lazy: LazyDocumentTransport = {
    lease: Effect.void,
    open: Effect.sync(() => {
      order.push("open");
      return transport;
    }),
  };
  expect(
    await Effect.runPromise(fetchNorthwestPage(NORTHWEST_ROOT, gate, lazy)),
  ).toBe(html);
  expect(order).toEqual(["gate", "open", "gate end"]);
  const deferred = await Effect.runPromise(
    fetchNorthwestPage(NORTHWEST_ROOT, gate, {
      lease: Effect.void,
      open: Effect.fail(busy),
    }),
  ).catch((error: unknown) => error);
  expect(ProviderChunkClock.deferralOf(deferred)).toBe(busy);
});

test("Kernel's concurrent browser refusal defers the chunk and releases the lease", async () => {
  // As Kernel answered a sixth browser on the Developer plan, Nov 23.
  const refusal = new KernelApiError({
    operation: "create",
    status: 429,
    code: "org_limit_exceeded",
    detail:
      "org limit exceeded for unified_concurrent_sessions: limit=5, utilization=5, requested=1",
  });
  const { sessions, events } = fakeSessions(servingPage(), null, {
    provider: "kernel",
    createFailure: refusal,
  });
  const failure = await Effect.runPromise(
    streamBigdInventory({ onBatch: ignore }, sessions).pipe(services),
  ).catch((error: unknown) => error);
  expect(ProviderChunkClock.deferralOf(failure)).toBeInstanceOf(
    ProviderCapacityDeferred,
  );
  expect(events).toEqual(["lease", "release"]);
});

test("Kernel's spending cap or used-up credit defers the chunk instead of failing it", async () => {
  const refusal = new KernelApiError({
    operation: "create",
    status: 403,
    code: null,
    detail: "spending cap reached",
  });
  const { sessions, events } = fakeSessions(servingPage(), null, {
    provider: "kernel",
    createFailure: refusal,
  });
  const failure = await Effect.runPromise(
    streamNorthwestInventory({ onBatch: ignore }, sessions).pipe(services),
  ).catch((error: unknown) => error);
  expect(ProviderChunkClock.deferralOf(failure)).toBeInstanceOf(
    ProviderCapacityDeferred,
  );
  expect(events).toEqual(["lease", "release"]);
});

test("a refusal is classified by the provider that sent it", async () => {
  // Hyperbrowser's rules do not know Kernel's error, so only the sessions'
  // own provider decides whether a refusal defers.
  const refusal = new KernelApiError({
    operation: "create",
    status: 429,
    code: "org_limit_exceeded",
    detail: "limit=5",
  });
  const { sessions } = fakeSessions(servingPage(), null, {
    provider: "hyperbrowser",
    createFailure: refusal,
  });
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      acquireBigdBrowser(sessions).pipe(
        Effect.flatMap((transport) => transport.open),
      ),
    ),
  );
  expect(exit).toEqual(
    Exit.fail(new BrowserSessionError({ phase: "open", cause: refusal })),
  );
});

test("a source configured for Kernel without KERNEL_API_KEY fails its open with a clear error and sends no Kernel request", async () => {
  const sent: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      sent.push(input instanceof Request ? input.url : String(input));
      throw new Error("unexpected request");
    },
    { preconnect: originalFetch.preconnect },
  );
  const sessions = DocumentTransport.kernel(undefined, "bigd", "page");
  expect(sessions.provider).toBe("kernel");
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      acquireBigdBrowser({ ...sessions, lease: Effect.void }).pipe(
        Effect.flatMap((transport) => transport.open),
      ),
    ),
  );
  expect(exit).toEqual(
    Exit.fail(
      new BrowserSessionError({
        phase: "open",
        cause: new KernelKeyMissing({ source: "bigd" }),
      }),
    ),
  );
  expect(new KernelKeyMissing({ source: "bigd" }).message).toContain(
    "KERNEL_API_KEY is not set, but bigd is configured to open Kernel browser sessions",
  );
  expect(sent).toEqual([]);
});

test.each([
  [
    "Vander Haags",
    (sessions: BrowserSessions) =>
      acquireVanderHaagsSession(sessions).pipe(Effect.asVoid),
  ],
  [
    "U Pull It Davie",
    (sessions: BrowserSessions) =>
      acquireUpullitDavieSession(sessions).pipe(Effect.asVoid),
  ],
] as const)(
  "%s defers on Kernel's concurrent browser refusal and releases its lease without connecting",
  async (_name, acquire) => {
    const refusal = new KernelApiError({
      operation: "create",
      status: 429,
      code: "org_limit_exceeded",
      detail: "limit=5",
    });
    const { sessions, events } = fakeSessions(servingPage(), null, {
      provider: "kernel",
      createFailure: refusal,
    });
    const exit = await Effect.runPromiseExit(Effect.scoped(acquire(sessions)));
    expect(
      Exit.isFailure(exit) &&
        Either.getLeft(Cause.failureOrCause(exit.cause)).pipe(
          Option.getOrUndefined,
        ),
    ).toBeInstanceOf(ProviderCapacityDeferred);
    expect(events).toEqual(["lease", "release"]);
  },
);

test("a session acquired without a page takes the lease and is stopped when its scope closes, before the lease is released", async () => {
  const { sessions, events } = fakeSessions(servingPage());
  const id = await Effect.runPromise(
    Effect.scoped(
      DocumentTransport.acquireSession(sessions).pipe(
        Effect.map((session) => session.id),
      ),
    ),
  );
  expect(id).toBe("s1");
  expect(events).toEqual(["lease", "create s1", "stop s1", "release"]);
});

test("each browser source opens sessions from the provider BROWSER_PROVIDERS names", () => {
  const keys = { hyperbrowserApiKey: "h", kernelApiKey: "k" };
  for (const source of [
    "bigd",
    "northwest",
    "vanderhaags",
    "upullitdavie",
    "six03",
    "citymotors",
    "michigantruck",
  ] as const) {
    expect(
      DocumentTransport.sourceSessions(source, keys, "page").provider,
    ).toBe(BROWSER_PROVIDERS[source]);
    expect(DocumentTransport.sourceBrowsers(source, keys).provider).toBe(
      BROWSER_PROVIDERS[source],
    );
  }
  expect(
    DocumentTransport.providerSessions("kernel", keys, "bigd", "page").provider,
  ).toBe("kernel");
  expect(
    DocumentTransport.providerSessions("hyperbrowser", keys, "bigd", "page")
      .provider,
  ).toBe("hyperbrowser");
});

test("navigation preserves HTTP 429/403 status and headers when CDP evicts the response body", async () => {
  // Reproduces Allied's 2026-12-19 failure on /parts/AUDI: a top-level
  // navigation gets HTTP 429 (x-urg-check: parts) whose inline script starts
  // a self-navigation, causing Chromium to evict the 429 body before
  // response.body() runs.
  const evicted = () =>
    Promise.reject(
      new Error(
        "body: Protocol error (Network.getResponseBody): No resource with given identifier found",
      ),
    );
  const { transport: rateLimited } = fakePage("navigation", (url) => ({
    ...navigation({
      status: 429,
      url,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "x-urg-check": "parts",
        "retry-after": "30",
      },
    }),
    body: evicted,
  }));

  const response = await rateLimited(ALLIED_ORIGIN + "/parts/AUDI", {
    signal: AbortSignal.timeout(1000),
    headers: { Accept: "text/html" },
  });
  expect(response.status).toBe(429);
  expect(response.redirected).toBe(false);
  expect(response.headers.get("x-urg-check")).toBe("parts");
  expect(response.headers.get("retry-after")).toBe("30");
  expect(response.body).toBeNull();

  // Clients receive the real HTTP 429 refusal instead of an opaque CDP error.
  const allied = await Effect.runPromise(
    Effect.either(
      readAlliedPage(ALLIED_ORIGIN + "/parts/AUDI", direct, {
        lease: Effect.void,
        open: Effect.succeed(rateLimited),
      }),
    ),
  );
  expect(allied._tag).toBe("Left");
  if (allied._tag === "Left")
    expect(allied.left.message).toContain("received HTTP429");

  const { transport: forbidden } = fakePage("navigation", (url) => ({
    ...navigation({
      status: 403,
      url,
      headers: {
        "content-type": "text/html",
        "cf-mitigated": "challenge",
      },
    }),
    body: evicted,
  }));
  await expect(
    Effect.runPromise(
      fetchBigdPage("/inventory/", { cookie: null }, direct, forbidden),
    ),
  ).rejects.toThrow("received 403");
});

test("navigation fails closed when CDP evicts an HTTP 200 response body instead of substituting HTML", async () => {
  const { transport } = fakePage("navigation", (url) => ({
    ...navigation({
      status: 200,
      url,
      headers: { "content-type": "text/html" },
    }),
    body: () =>
      Promise.reject(
        new Error(
          "body: Protocol error (Network.getResponseBody): No resource with given identifier found",
        ),
      ),
  }));
  await expect(
    transport(ALLIED_ORIGIN + "/parts/AUDI", {
      signal: AbortSignal.timeout(1000),
      headers: { Accept: "text/html" },
    }),
  ).rejects.toThrow(
    "returned HTTP 200, but Chromium evicted its response body",
  );
});

test("navigation rethrows non-eviction response.body() errors even on non-200 responses", async () => {
  const { transport } = fakePage("navigation", (url) => ({
    ...navigation({
      status: 500,
      url,
      headers: { "content-type": "text/html" },
    }),
    body: () =>
      Promise.reject(
        new Error("Target page, context or browser has been closed"),
      ),
  }));
  await expect(
    transport(ALLIED_ORIGIN + "/parts/AUDI", {
      signal: AbortSignal.timeout(1000),
      headers: { Accept: "text/html" },
    }),
  ).rejects.toThrow("Target page, context or browser has been closed");
});

test("fetch-after mode accepts a per-origin landing resolver and still enforces same-origin landing URLs", async () => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        new Response(html, { headers: { "content-type": "text/html" } }),
      { preconnect: originalFetch.preconnect },
    ),
  );
  const { transport, log } = fakePage(
    { fetchAfter: (origin) => origin + "/cdn-cgi/trace" },
    (url) => navigation({ status: 200, url, headers: {} }),
  );
  await transport("https://alpha.example/parts/AUDI", {
    signal: AbortSignal.timeout(1000),
    headers: { Accept: "text/html" },
  });
  await transport("https://alpha.example/parts/BMW", {
    signal: AbortSignal.timeout(1000),
    headers: { Accept: "text/html" },
  });
  await transport("https://beta.example/parts/AUDI", {
    signal: AbortSignal.timeout(1000),
    headers: { Accept: "text/html" },
  });
  expect(log).toEqual([
    "goto https://alpha.example/cdn-cgi/trace",
    "fetch https://alpha.example/parts/AUDI",
    "fetch https://alpha.example/parts/BMW",
    "goto https://beta.example/cdn-cgi/trace",
    "fetch https://beta.example/parts/AUDI",
  ]);

  const { transport: foreign, log: foreignLog } = fakePage(
    { fetchAfter: () => "https://other.example/cdn-cgi/trace" },
    ok,
  );
  await expect(
    foreign("https://alpha.example/parts/AUDI", {
      signal: AbortSignal.timeout(1000),
      headers: { Accept: "text/html" },
    }),
  ).rejects.toThrow("is not on https://alpha.example");
  expect(foreignLog).toEqual([]);
});
