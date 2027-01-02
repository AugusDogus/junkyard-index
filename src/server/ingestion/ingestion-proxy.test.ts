import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { Effect, Layer } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import { fetchCrawlDocument } from "./crawl-traffic";
import { alliedProxyTransport } from "./allied-client";
import { DocumentTransport, type BrowserSessions } from "./document-transport";
import { Config, Database } from "./context";
import { urgiisPageReader } from "./urgiis-client";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { UrgiisTenant } from "./urgiis-tenant";
import { fetchAviationPage } from "./aviation-client";
import { AVIATION_MAKES } from "./aviation-yard-metadata";
import { readCaltonPage } from "./calton-client";
import { CALTON_MAKES } from "./calton-contract";
import { fetchCentralPage } from "./central-client";
import { CENTRAL_MAKES } from "./central-yard-metadata";
import { readJimsimportPage } from "./jimsimport-client";
import { JIMSIMPORT_CATALOG } from "./jimsimport-yard-metadata";
import { fetchScottsPage } from "./scotts-client";
import { SCOTTS_MAKES } from "./scotts-yard-metadata";
import { streamAlliedInventoryFromProvider } from "./allied-connector";
import { ALLIED_CONTRACT } from "./allied-configuration";
import { streamNorthwestInventory } from "./northwest-connector";
import { streamSix03Inventory } from "./six03-connector";
import { streamCitymotorsInventory } from "./citymotors-connector";

const TEST_PROXY =
  "http://user_proxy:secretPass99@core-residential.evomi.com:1000";
const VALID_HTML = "<!doctype html><html><body>ok</body></html>";

function proxyOf(init?: RequestInit): string | undefined {
  if (!init || !("proxy" in init)) return undefined;
  return typeof init.proxy === "string" ? init.proxy : undefined;
}

function mockFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
) {
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: globalThis.fetch.preconnect }),
  );
}

function failingBrowserSessions(events: string[]): BrowserSessions {
  return {
    provider: "kernel",
    lease: Effect.sync(() => {
      events.push("lease");
    }),
    create: async () => {
      events.push("create");
      throw new Error("Browser session should not be opened when proxy is set");
    },
    stop: async () => {
      events.push("stop");
    },
    connect: async () => {
      events.push("connect");
      throw new Error("Browser connect should not run when proxy is set");
    },
  };
}

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

describe("IngestionProxy", () => {
  test("reads only INGESTION_PROXY_URL and ignores global HTTPS_PROXY/HTTP_PROXY", () => {
    expect(
      IngestionProxy.fromEnv({
        HTTPS_PROXY: TEST_PROXY,
        HTTP_PROXY: TEST_PROXY,
      }),
    ).toBeUndefined();
    expect(
      IngestionProxy.fromEnv({ INGESTION_PROXY_URL: "   " }),
    ).toBeUndefined();
    expect(
      IngestionProxy.fromEnv({ INGESTION_PROXY_URL: `  ${TEST_PROXY}  ` }),
    ).toBe(TEST_PROXY);
  });

  test("redacts proxy URLs and credentials from error messages and nested causes", () => {
    const inner = new Error(`Proxy tunnel failed via ${TEST_PROXY}`);
    const outer = new Error("Request failed with secretPass99", {
      cause: inner,
    });
    const redacted = IngestionProxy.redactError(outer, TEST_PROXY);
    expect(redacted).toBeInstanceOf(Error);
    if (redacted instanceof Error) {
      expect(redacted.message).not.toContain("secretPass99");
      expect(redacted.message).not.toContain("user_proxy");
      expect(redacted.cause).toBeInstanceOf(Error);
      if (redacted.cause instanceof Error) {
        expect(redacted.cause.message).not.toContain("secretPass99");
        expect(redacted.cause.message).not.toContain("user_proxy");
        expect(redacted.cause.message).toContain("[REDACTED_PROXY]");
      }
    }
  });

  test("preserves DOMException TimeoutError unchanged when no credentials appear", () => {
    const timeout = new DOMException("signal timed out", "TimeoutError");
    expect(IngestionProxy.redactError(timeout, TEST_PROXY)).toBe(timeout);
  });

  test("classifies EPROTO and SSL record handshake errors as transient proxy tunnel errors", () => {
    const eproto = Object.assign(
      new Error(
        "write EPROTO 140234:error:1408F10B:SSL routines:ssl3_get_record:wrong version number",
      ),
      { code: "EPROTO" },
    );
    const sslWrongVersion = Object.assign(new Error("TLS handshake failed"), {
      code: "ERR_SSL_WRONG_VERSION_NUMBER",
    });
    const wrapped = new TypeError("fetch failed", { cause: eproto });
    const messageOnly = new Error(
      "SSL routines:OPENSSL_internal:WRONG_VERSION_NUMBER",
    );
    const timeout = new DOMException("signal timed out", "TimeoutError");
    const certVerifyFailed = new Error(
      "SSL routines:tls_process_server_certificate:certificate verify failed",
    );
    const badRecordMac = new Error(
      "SSL routines:ssl3_get_record:decryption failed or bad record mac",
    );
    const unrelated = new Error("HTTP 404 Not Found");

    expect(IngestionProxy.isTransientTunnelError(eproto)).toBe(true);
    expect(IngestionProxy.isTransientTunnelError(sslWrongVersion)).toBe(true);
    expect(IngestionProxy.isTransientTunnelError(wrapped)).toBe(true);
    expect(IngestionProxy.isTransientTunnelError(messageOnly)).toBe(true);
    expect(IngestionProxy.isTransientTunnelError(timeout)).toBe(false);
    expect(IngestionProxy.isTransientTunnelError(certVerifyFailed)).toBe(false);
    expect(IngestionProxy.isTransientTunnelError(badRecordMac)).toBe(false);
    expect(IngestionProxy.isTransientTunnelError(unrelated)).toBe(false);
  });
});

describe("fetchCrawlDocument and DocumentTransport.proxiedLazy", () => {
  test("attaches Bun per-request proxy only when opted in and scrubs rejected errors", async () => {
    const seen: { url: string; proxy: string | undefined }[] = [];
    mockFetch(async (input, init) => {
      seen.push({ url: String(input), proxy: proxyOf(init) });
      return new Response(VALID_HTML, {
        headers: { "content-type": "text/html" },
      });
    });

    await fetchCrawlDocument("https://direct.example.com/", { method: "GET" });
    await fetchCrawlDocument(
      "https://proxied.example.com/",
      { method: "GET" },
      "yard-a",
      TEST_PROXY,
    );

    expect(seen).toEqual([
      { url: "https://direct.example.com/", proxy: undefined },
      { url: "https://proxied.example.com/", proxy: TEST_PROXY },
    ]);

    spyOn(globalThis, "fetch").mockRestore();
    mockFetch(async () => {
      throw new Error(`connect failed through ${TEST_PROXY}`);
    });

    let caught: unknown;
    try {
      await fetchCrawlDocument(
        "https://proxied.example.com/",
        { method: "GET" },
        undefined,
        TEST_PROXY,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).not.toContain("secretPass99");
      expect(caught.message).toContain("[REDACTED_PROXY]");
    }
  });

  test("retries once on a transient residential proxy ECONNRESET and never retries direct requests", async () => {
    let attempts = 0;
    mockFetch(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error(
          "ECONNRESET: The socket connection was closed unexpectedly.",
        );
      }
      return new Response(VALID_HTML, {
        headers: { "content-type": "text/html" },
      });
    });

    const res = await fetchCrawlDocument(
      "https://proxied.example.com/",
      { method: "GET" },
      undefined,
      TEST_PROXY,
    );
    expect(res.status).toBe(200);
    expect(attempts).toBe(2);

    attempts = 0;
    let directCaught: unknown;
    try {
      await fetchCrawlDocument("https://direct.example.com/", {
        method: "GET",
      });
    } catch (error) {
      directCaught = error;
    }
    expect(directCaught).toBeInstanceOf(Error);
    expect(attempts).toBe(1);
  });

  test("rotates the Evomi sticky session once and retries on EPROTO TLS handshake errors", async () => {
    const stickyProxy = IngestionProxy.withStickySession(
      TEST_PROXY,
      "orig1234",
    );
    const proxiesSeen: (string | undefined)[] = [];
    mockFetch(async (_input, init) => {
      proxiesSeen.push(proxyOf(init));
      if (proxiesSeen.length === 1) {
        throw Object.assign(
          new Error(
            "EPROTO: error:1408F10B:SSL routines:ssl3_get_record:wrong version number",
          ),
          { code: "EPROTO" },
        );
      }
      return new Response(VALID_HTML, {
        headers: { "content-type": "text/html" },
      });
    });

    const res = await fetchCrawlDocument(
      "https://alliedautowrecking.com/parts/makes/",
      { method: "GET" },
      undefined,
      stickyProxy,
    );
    expect(res.status).toBe(200);
    expect(proxiesSeen).toHaveLength(2);
    expect(proxiesSeen[0]).toBe(stickyProxy);
    expect(proxiesSeen[1]).toMatch(
      /^http:\/\/user_proxy:secretPass99_session-[a-z0-9]{8}@core-residential\.evomi\.com:1000\/$/,
    );
    expect(proxiesSeen[1]).not.toBe(stickyProxy);
  });

  test("DocumentTransport.proxiedLazy forwards proxy per request without browser leases", async () => {
    const seen: (string | undefined)[] = [];
    mockFetch(async (_input, init) => {
      seen.push(proxyOf(init));
      return new Response(VALID_HTML, {
        headers: { "content-type": "text/html" },
      });
    });

    const lazy = DocumentTransport.proxiedLazy(TEST_PROXY);
    const transport = await Effect.runPromise(
      lazy.lease.pipe(Effect.zipRight(lazy.open)),
    );
    await transport("https://allied.example.com/", {
      signal: AbortSignal.timeout(5_000),
      headers: { Accept: "text/html" },
    });
    expect(seen).toEqual([TEST_PROXY]);
  });
});

describe("URG IIS Ace tenant proxy routing", () => {
  test("the tenants that refuse the container's network use the proxy or Boat, and qualification strips transport", () => {
    const proxyTenants = URGIIS_TENANTS.filter((t) => t.transport === "proxy");
    const boatTenants = URGIIS_TENANTS.filter((t) => t.transport === "boat");
    const browserTenants = URGIIS_TENANTS.filter(
      (t) => t.transport === "browser",
    );
    expect(proxyTenants.map((t) => t.code)).toEqual([
      "tilghmans",
      "fitz",
      "chuckran",
      "ace-st-paul",
      "lambert",
      "norbs",
    ]);
    expect(boatTenants.map((t) => t.code)).toEqual([
      "stroud",
      "united",
      "ace-iowa",
      "lentini",
      "dings",
      "premier",
      "junior-sinn",
      "az",
    ]);
    expect(browserTenants).toEqual([]);

    for (const boatTenant of boatTenants) {
      expect(boatTenant.requestTimeoutMs).toBe(120_000);
    }

    const stroud = boatTenants.find((t) => t.code === "stroud");
    expect(stroud).toMatchObject({
      code: "stroud",
      urgid: "NC62",
      transport: "boat",
      origin: "https://www.rstroud.com",
      makesPath: "/used-parts/makes/",
      cookie: null,
      pacingMs: 8_000,
      requestTimeoutMs: 120_000,
    });

    const ace = proxyTenants.find((t) => t.code === "ace-st-paul");
    expect(ace).toBeDefined();
    if (ace) {
      expect(UrgiisTenant.qualification(ace)).toEqual(
        UrgiisTenant.qualification({ ...ace, transport: "browser" }),
      );
    }
  });

  test("routes stroud through the Boat reader with its timeout and pacing, never proxy or Kernel", async () => {
    const stroud = URGIIS_TENANTS.find((t) => t.code === "stroud");
    expect(stroud).toBeDefined();
    if (!stroud) return;

    const events: string[] = [];
    const directCalls: string[] = [];
    const boatCalls: {
      url: string;
      landing: string;
      timeoutMs: number;
      pacingMs: number;
    }[] = [];
    let readyCalls = 0;

    const customDoc = async (url: string) => {
      directCalls.push(url);
      return new Response(VALID_HTML, {
        headers: { "content-type": "text/html" },
      });
    };

    const stroudFast = { ...stroud, pacingMs: 0 };
    const html = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const readPage = yield* urgiisPageReader(
            failingBrowserSessions(events),
            customDoc,
            TEST_PROXY,
            {
              ready: async () => {
                readyCalls += 1;
              },
              read: async (url, landing, init) => {
                boatCalls.push({
                  url,
                  landing,
                  timeoutMs: init.timeoutMs,
                  pacingMs: init.pacingMs,
                });
                return new Response(VALID_HTML, {
                  headers: { "content-type": "text/html" },
                });
              },
            },
          );
          return yield* readPage(
            stroudFast.origin + stroudFast.makesPath,
            stroudFast,
          );
        }),
      ),
    );

    expect(html).toBe(VALID_HTML);
    expect(readyCalls).toBe(1);
    expect(boatCalls).toEqual([
      {
        url: "https://www.rstroud.com/used-parts/makes/",
        landing: "https://www.rstroud.com/used-parts/makes/",
        timeoutMs: 120_000,
        pacingMs: 0,
      },
    ]);
    expect(directCalls).toEqual([]);
    expect(events).toEqual([]);

    const unconfigured = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const readPage = yield* urgiisPageReader(
            failingBrowserSessions(events),
            customDoc,
            TEST_PROXY,
            null,
          );
          return yield* Effect.either(
            readPage(stroudFast.origin + stroudFast.makesPath, stroudFast),
          );
        }),
      ),
    );
    expect(unconfigured._tag).toBe("Left");
    expect(directCalls).toEqual([]);
    expect(events).toEqual([]);
  });

  test("proxies ace-st-paul with zero browser opens and keeps eagle direct", async () => {
    const ace = URGIIS_TENANTS.find((t) => t.code === "ace-st-paul");
    const eagle = URGIIS_TENANTS.find((t) => t.code === "eagle");
    expect(ace).toBeDefined();
    expect(eagle).toBeDefined();
    if (!ace || !eagle) return;

    const aceFast = { ...ace, pacingMs: 0 };
    const eagleFast = { ...eagle, pacingMs: 0 };
    const events: string[] = [];
    const calls: { url: string; proxy: string | undefined }[] = [];
    const customDoc = async (
      url: string,
      _init: RequestInit,
      _yard?: string,
      proxy?: string,
    ) => {
      calls.push({ url, proxy });
      return new Response(VALID_HTML, {
        headers: { "content-type": "text/html" },
      });
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const readPage = yield* urgiisPageReader(
            failingBrowserSessions(events),
            customDoc,
            TEST_PROXY,
          );
          expect(
            yield* readPage(aceFast.origin + aceFast.makesPath, aceFast),
          ).toBe(VALID_HTML);
          expect(
            yield* readPage(eagleFast.origin + eagleFast.makesPath, eagleFast),
          ).toBe(VALID_HTML);
        }),
      ),
    );

    expect(events).toEqual([]);
    expect(calls).toEqual([
      { url: aceFast.origin + aceFast.makesPath, proxy: TEST_PROXY },
      { url: eagleFast.origin + eagleFast.makesPath, proxy: undefined },
    ]);
  });

  const readAce = async (
    refuse: (session: string | undefined, url: string) => boolean,
    pages: number,
    headers: Record<string, string> = {},
  ) => {
    const found = URGIIS_TENANTS.find((t) => t.code === "ace-st-paul");
    if (!found) throw new Error("ace-st-paul is not configured");
    const ace = { ...found, pacingMs: 0 };
    const sessions: (string | undefined)[] = [];
    let next = 0;
    const outcomes = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const readPage = yield* urgiisPageReader(
            failingBrowserSessions([]),
            async (url, _init, _yard, proxy) => {
              const session = proxy?.match(/_session-([a-z0-9]+)/)?.[1];
              sessions.push(session);
              return refuse(session, url)
                ? new Response("<title>Attention Required!</title>", {
                    status: 403,
                    headers: { "content-type": "text/html", ...headers },
                  })
                : new Response(VALID_HTML, {
                    headers: { "content-type": "text/html" },
                  });
            },
            TEST_PROXY,
            null,
            () => ({
              ...BrowserProfiles.createSession(),
              sessionId: `rotated${++next}`,
            }),
          );
          return yield* Effect.forEach(Array.from({ length: pages }), () =>
            Effect.either(readPage(ace.origin + ace.makesPath, ace)),
          );
        }),
      ),
    );
    return { outcomes, sessions };
  };

  test("a URG yard refused at one proxy address is read from the next, which it keeps", async () => {
    const { outcomes, sessions } = await readAce((s) => s === undefined, 2);
    expect(outcomes.map((o) => o._tag)).toEqual(["Right", "Right"]);
    expect(sessions).toEqual([undefined, "rotated1", "rotated1"]);
  });

  test("a URG page refused at every address tried still blocks its yard", async () => {
    const { outcomes, sessions } = await readAce(() => true, 1);
    expect(sessions).toEqual([undefined, "rotated1", "rotated2"]);
    expect(outcomes[0]).toMatchObject({
      _tag: "Left",
      left: { kind: "blocked", status: 403 },
    });
  });

  test("a chunk stops trying new addresses for a URG yard after four", async () => {
    const { sessions } = await readAce(() => true, 4);
    expect(new Set(sessions).size).toBe(5);
    expect(sessions).toHaveLength(8);
  });

  test("a 403 that names a Retry-After is not retried from a new address", async () => {
    const { sessions } = await readAce(() => true, 1, { "retry-after": "60" });
    expect(sessions).toEqual([undefined]);
  });

  test("falls back to browser session for proxy tenant only when proxyUrl is unset", async () => {
    const ace = URGIIS_TENANTS.find((t) => t.code === "ace-st-paul");
    expect(ace).toBeDefined();
    if (!ace) return;

    const events: string[] = [];
    const servingSessions: BrowserSessions = {
      provider: "kernel",
      lease: Effect.sync(() => {
        events.push("lease");
      }),
      create: async () => {
        events.push("create");
        return { id: "s1", wsEndpoint: "ws://fake" };
      },
      stop: async () => {
        events.push("stop");
      },
      connect: async () => ({
        page: {
          url: () => `${ace.origin}/cdn-cgi/trace`,
          goto: async () => null,
          evaluate: async () => ({
            status: 200,
            url: ace.origin + ace.makesPath,
            redirected: false,
            headers: [["content-type", "text/html"]],
            body: Buffer.from(VALID_HTML).toString("base64"),
          }),
          cancel: async () => undefined,
        },
        close: async () => undefined,
      }),
    };

    const html = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const readPage = yield* urgiisPageReader(
            servingSessions,
            fetchCrawlDocument,
            undefined,
          );
          return yield* readPage(ace.origin + ace.makesPath, {
            ...ace,
            pacingMs: 0,
          });
        }),
      ),
    );
    expect(html).toBe(VALID_HTML);
    expect(events).toEqual(["lease", "create", "stop"]);
  });
});

describe("URG AWS ALB clients opt-in proxy routing", () => {
  test("aviation, calton, central, jimsimport, and scotts pass proxy when configured and omit when unset", async () => {
    const seen: { url: string; proxy: string | undefined }[] = [];
    mockFetch(async (input, init) => {
      seen.push({ url: String(input), proxy: proxyOf(init) });
      return new Response(VALID_HTML, {
        headers: { "content-type": "text/html" },
      });
    });

    await Effect.runPromise(
      fetchAviationPage(AVIATION_MAKES, { proxy: TEST_PROXY }),
    );
    await Effect.runPromise(
      readCaltonPage(CALTON_MAKES, { proxy: TEST_PROXY }),
    );
    await Effect.runPromise(
      fetchCentralPage(CENTRAL_MAKES, { proxy: TEST_PROXY }),
    );
    await Effect.runPromise(
      readJimsimportPage(JIMSIMPORT_CATALOG, { proxy: TEST_PROXY }),
    );
    await Effect.runPromise(
      fetchScottsPage(SCOTTS_MAKES, { proxy: TEST_PROXY }),
    );

    expect(seen).toEqual([
      { url: AVIATION_MAKES, proxy: TEST_PROXY },
      { url: CALTON_MAKES, proxy: TEST_PROXY },
      { url: CENTRAL_MAKES, proxy: TEST_PROXY },
      { url: JIMSIMPORT_CATALOG, proxy: TEST_PROXY },
      { url: SCOTTS_MAKES, proxy: TEST_PROXY },
    ]);

    seen.length = 0;
    const prevEnv = process.env.INGESTION_PROXY_URL;
    delete process.env.INGESTION_PROXY_URL;
    try {
      await Effect.runPromise(fetchAviationPage(AVIATION_MAKES));
      expect(seen).toEqual([{ url: AVIATION_MAKES, proxy: undefined }]);
    } finally {
      if (prevEnv !== undefined) process.env.INGESTION_PROXY_URL = prevEnv;
    }
  });
});

describe("Migrated IP-blocked connectors bypass Kernel when INGESTION_PROXY_URL is set", () => {
  test("allied, northwest, six03, and citymotors use proxied fetch with zero Kernel calls", async () => {
    const seen: { url: string; proxy: string | undefined }[] = [];
    mockFetch(async (input, init) => {
      seen.push({ url: String(input), proxy: proxyOf(init) });
      return new Response("forbidden", {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    });

    const proxyConfigLayer = Layer.succeed(Config, {
      betterStackHeartbeatUrl: undefined,
      hyperbrowserApiKey: "",
      kernelApiKey: undefined,
      ingestionProxyUrl: TEST_PROXY,
    });
    const databaseLayer = Layer.succeed(
      Database,
      drizzle(createClient({ url: ":memory:" })),
    );
    const layer = Layer.mergeAll(proxyConfigLayer, databaseLayer);

    await Promise.all([
      Effect.runPromiseExit(
        streamAlliedInventoryFromProvider({
          contract: ALLIED_CONTRACT,
          previousUniqueInventory: null,
          maxPages: 1,
          onBatch: () => Effect.void,
        }).pipe(Effect.provide(layer)),
      ),
      Effect.runPromiseExit(
        streamNorthwestInventory({
          maxPages: 1,
          onBatch: () => Effect.void,
        }).pipe(Effect.provide(proxyConfigLayer)),
      ),
      Effect.runPromiseExit(
        streamSix03Inventory({
          maxPages: 1,
          onBatch: () => Effect.void,
        }).pipe(Effect.provide(layer)),
      ),
      Effect.runPromiseExit(
        streamCitymotorsInventory({
          maxPages: 1,
          onBatch: () => Effect.void,
        }).pipe(Effect.provide(layer)),
      ),
    ]);

    const rotatingHosts = new Set([
      "northwestautoparts.com",
      "603autosalvage.com",
    ]);
    const nonRotating = seen.filter(
      (entry) => !rotatingHosts.has(new URL(entry.url).hostname),
    );
    const northwest = seen.filter(
      (entry) => new URL(entry.url).hostname === "northwestautoparts.com",
    );
    const six03 = seen.filter(
      (entry) => new URL(entry.url).hostname === "603autosalvage.com",
    );
    // Allied and City Motors each resend a refused read once on a new session.
    for (const host of ["alliedautowrecking.com", "citymotorsparts.com"]) {
      const sent = nonRotating.filter(
        (entry) => new URL(entry.url).hostname === host,
      );
      expect(sent).toHaveLength(2);
      expect(sent[0]?.proxy).toBe(TEST_PROXY);
      expect(sent[1]?.proxy).toContain("_session-");
    }
    expect(nonRotating).toHaveLength(4);
    // Northwest and Six03 rotate their Evomi sticky session up to 2 times on HTTP 403.
    for (const rotated of [northwest, six03]) {
      expect(rotated).toHaveLength(3);
      expect(rotated[0]?.proxy).toBe(TEST_PROXY);
      expect(rotated[1]?.proxy).toMatch(
        /^http:\/\/user_proxy:secretPass99_session-[a-z0-9]{8}@core-residential\.evomi\.com:1000\/$/,
      );
      expect(rotated[2]?.proxy).toMatch(
        /^http:\/\/user_proxy:secretPass99_session-[a-z0-9]{8}@core-residential\.evomi\.com:1000\/$/,
      );
      expect(new Set(rotated.map((entry) => entry.proxy)).size).toBe(3);
    }
  }, 15_000);
});

describe("fetchCrawlDocument refused proxy sessions", () => {
  function refusing(statuses: readonly number[]) {
    const sent: (string | undefined)[] = [];
    mockFetch(async (_input, init) => {
      sent.push(proxyOf(init));
      return new Response(VALID_HTML, {
        status: statuses[sent.length - 1] ?? 403,
      });
    });
    return sent;
  }

  const read = (session: string, opted = true) =>
    fetchCrawlDocument(
      "https://proxied.example.com/",
      { method: "GET" },
      undefined,
      IngestionProxy.withStickySession(TEST_PROXY, session),
      opted ? { timeoutMs: 5_000, delayMs: 0 } : undefined,
    );

  test("retries a 403 once on a fresh session", async () => {
    const sent = refusing([403, 200]);
    expect((await read("legacy001")).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]);
  });

  test("stops after the second 403", async () => {
    const sent = refusing([]);
    expect((await read("legacy002")).status).toBe(403);
    expect((await read("legacy002")).status).toBe(403);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toBe(sent[1]);
  });

  test("leaves callers that change sessions themselves alone", async () => {
    const sent = refusing([]);
    expect((await read("legacy003", false)).status).toBe(403);
    expect(sent).toHaveLength(1);
  });
});

describe("live proxy transports with a refused session", () => {
  test("Allied cancels the refused body and reads the page on a fresh session", async () => {
    const events: string[] = [];
    mockFetch(async (_input, init) => {
      events.push(proxyOf(init) ?? "direct");
      if (events.length > 1) return new Response(VALID_HTML);
      const body = new ReadableStream({
        cancel: () => {
          events.push("cancelled");
        },
      });
      return new Response(body, { status: 403 });
    });

    const transport = await Effect.runPromise(
      alliedProxyTransport(
        IngestionProxy.withStickySession(TEST_PROXY, "allied001"),
      ).open,
    );
    const response = await transport("https://proxied.example.com/parts/", {
      signal: new AbortController().signal,
      headers: {},
    });

    expect(response.status).toBe(200);
    expect(events).toHaveLength(3);
    expect(events[1]).toBe("cancelled");
    expect(events[2]).not.toBe(events[0]);
  }, 10_000);

  test("keeps the 403 when there is no time left to resend", async () => {
    let sends = 0;
    mockFetch(async () => {
      sends += 1;
      return new Response(VALID_HTML, { status: 403 });
    });
    const response = await fetchCrawlDocument(
      "https://proxied.example.com/",
      { method: "GET" },
      undefined,
      IngestionProxy.withStickySession(TEST_PROXY, "late00001"),
      { timeoutMs: 1_000, delayMs: 2_000 },
    );
    expect(response.status).toBe(403);
    expect(sends).toBe(1);
  });
});
