import { afterEach, expect, test } from "bun:test";
import { Effect, Either, Fiber, TestClock, TestContext } from "effect";
import {
  streamNorthwestInventoryWithRequestGate,
  type NorthwestStreamResult,
} from "./northwest-connector";
import {
  NORTHWEST_NATIVE_TRANSPORT,
  NORTHWEST_PROXY_403_MAX_RETRIES,
  NorthwestProviderError,
  fetchNorthwestPage,
  northwestProxyTransport,
} from "./northwest-client";
import { BrowserProfiles, type CrawlSessionState } from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import { NorthwestCursor } from "./northwest-cursor";
import type { LazyDocumentTransport } from "./document-transport";
import {
  NORTHWEST_MAKES,
  NORTHWEST_ORIGIN,
  NORTHWEST_ROOT,
} from "./northwest-yard-metadata";
import {
  durableSourceChunkProgressError,
  isDurableSourceCursorTerminal,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./durable-source";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
const MAKE = "/parts/ACURA";
const MODELS = 12;
const DONORS = 200;
const envelope = (content: string) =>
  `<!doctype html><html><head><script>var urgid = 'AK01'; var iisHomeUrl = 'northwestautoparts.com';</script></head><body>${content}<footer>Northwest Auto Parts 5700 Camelot Drive Anchorage, AK 99504 907-333-6531</footer></body></html>`;
const directory = (
  controls: { path: string; label: string; count: number }[],
) =>
  envelope(
    controls
      .map(
        (c) =>
          `<a class="iis-center-block" href="${NORTHWEST_ORIGIN + c.path}">${c.label} <span class="badge">${c.count}</span></a>`,
      )
      .join(""),
  );
const modelPage = (i: number) =>
  envelope(
    `<h1>Used ACURA M${i} Parts</h1>` +
      Array.from({ length: DONORS }, (_, n) => {
        const stock = `ST${i}-${n}`;
        const vin = "1HGCM82633A" + String(i * 1000 + n + 1).padStart(6, "0");
        return `<div class="card card-price"><div class="car-details"><b>Stock:</b> ${stock}<br><b>Year:</b> 2010<br><b>Make/Model:</b> ACURA M${i}<br><b>Vin:</b> ${vin}<br></div><a href="${NORTHWEST_ORIGIN}/parts/ACURA/M${i}/${stock}/2010">See Parts</a></div>`;
      }).join(""),
  );

/** Twelve ACURA models with 200 donors each, above the coverage floor. */
function transport() {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const model = /\/parts\/ACURA\/M(\d+)\/$/.exec(url);
      const body =
        url === NORTHWEST_ROOT
          ? envelope(`<a href="${NORTHWEST_MAKES}">Parts</a>`)
          : url === NORTHWEST_MAKES
            ? directory([
                { path: MAKE, label: "ACURA", count: MODELS * DONORS },
              ])
            : url === NORTHWEST_ORIGIN + MAKE
              ? directory(
                  Array.from({ length: MODELS }, (_, i) => ({
                    path: `${MAKE}/M${i}/`,
                    label: "M" + i,
                    count: DONORS,
                  })),
                )
              : model
                ? modelPage(Number(model[1]))
                : undefined;
      if (body === undefined) throw new Error("Unexpected request " + url);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
}

test("Northwest cold crawl ends on a terminal census cursor and its first checkpoint is not terminal", async () => {
  transport();
  let cursor: NorthwestCursor = NorthwestCursor.initial;
  let midWire: string | null = null;
  for (let chunk = 0; chunk < 20 && cursor.phase !== "complete"; chunk++) {
    const result: NorthwestStreamResult = await Effect.runPromise(
      streamNorthwestInventoryWithRequestGate(
        { startCursor: cursor, maxPages: 3, onBatch: () => Effect.void },
        gate,
      ),
    );
    const wire = serializeDurableSourceCursor(result.cursor);
    midWire ??= wire;
    cursor = parseDurableSourceCursor("northwest", wire);
  }
  expect(cursor.phase).toBe("complete");
  const wire = serializeDurableSourceCursor(cursor);
  const parsed = parseDurableSourceCursor("northwest", wire);
  expect(serializeDurableSourceCursor(parsed)).toBe(wire);
  if (parsed.phase !== "complete") throw new Error("Expected terminal cursor");
  expect(parsed.census?.models.length ?? 0).toBeGreaterThan(0);
  expect(isDurableSourceCursorTerminal("northwest", wire)).toBe(true);
  expect(midWire).not.toBeNull();
  expect(midWire).not.toBe(wire);
  expect(isDurableSourceCursorTerminal("northwest", midWire)).toBe(false);
});

async function runWithTestClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(Effect.either(effect));
      while (fiber.unsafePoll() === null) {
        yield* TestClock.adjust("1 second");
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
}

test("Northwest pauses with validated checkpoint when chunk work exceeds soft budget after >= 1 page", async () => {
  transport();
  let opened = false;
  const slowBrowser: LazyDocumentTransport = {
    lease: Effect.void,
    open: Effect.suspend(() => {
      if (opened) {
        return Effect.succeed((url, init) =>
          fetch(url, {
            method: "GET",
            redirect: "manual",
            signal: init.signal,
            headers: { ...init.headers },
          }),
        );
      }
      opened = true;
      return Effect.sleep("75 seconds").pipe(
        Effect.as(
          (
            url: string,
            init: {
              signal: AbortSignal;
              headers: Readonly<Record<string, string>>;
            },
          ) =>
            fetch(url, {
              method: "GET",
              redirect: "manual",
              signal: init.signal,
              headers: { ...init.headers },
            }),
        ),
      );
    }),
  };
  const slowGate = <A, E, R>(request: Effect.Effect<A, E, R>) =>
    request.pipe(Effect.ensuring(Effect.sleep("25 seconds")));

  const outcome = await runWithTestClock(
    streamNorthwestInventoryWithRequestGate(
      {
        startCursor: NorthwestCursor.initial,
        maxPages: 8,
        onBatch: () => Effect.void,
      },
      slowGate,
      slowBrowser,
    ),
  );
  if (Either.isLeft(outcome)) throw outcome.left;
  expect(outcome.right.status).toBe("paused");
  expect(outcome.right.pagesProcessed).toBe(2);
  expect(outcome.right.cursor.phase).toBe("makes");
  expect(
    durableSourceChunkProgressError(NorthwestCursor.initial, outcome.right),
  ).toBeNull();
});

test("Northwest zero-progress hang still triggers the three-minute hard chunk deadline", async () => {
  transport();
  const hungBrowser: LazyDocumentTransport = {
    lease: Effect.void,
    open: Effect.sleep("4 minutes").pipe(
      Effect.andThen(Effect.dieMessage("should have timed out")),
    ),
  };

  const outcome = await runWithTestClock(
    streamNorthwestInventoryWithRequestGate(
      {
        startCursor: NorthwestCursor.initial,
        maxPages: 8,
        onBatch: () => Effect.void,
      },
      gate,
      hungBrowser,
    ),
  );
  expect(Either.isLeft(outcome)).toBe(true);
  if (Either.isLeft(outcome)) {
    expect(outcome.left).toBeInstanceOf(NorthwestProviderError);
    expect(outcome.left.message).toContain("Three-minute limit exceeded");
  }
});

const EVOMI_PROXY =
  "http://evomiuser:secretPass_country-US@core-residential.evomi.com:1000";
const OTHER_PROXY = "http://otheruser:otherPass@proxy.other-provider.net:8080";

function proxyOf(init?: RequestInit): string | undefined {
  if (!init || !("proxy" in init)) return undefined;
  return typeof init.proxy === "string" ? init.proxy : undefined;
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

function makeTestSession(seed: number, sessionId: string): CrawlSessionState {
  return {
    profile: BrowserProfiles.generate(() => seed),
    sessionId,
  };
}

function sessionQueue(sessions: readonly CrawlSessionState[]) {
  let index = 0;
  return (): CrawlSessionState => {
    const next = sessions[index];
    if (!next) {
      throw new Error(`Unexpected extra session rotation #${index + 1}`);
    }
    index += 1;
    return next;
  };
}

test("Northwest rotates Evomi sticky session and browser profile on HTTP 403, succeeds on retry, and keeps the rotated session for later pages", async () => {
  const s0 = makeTestSession(0.1, "sess0001");
  const s1 = makeTestSession(0.65, "sess0002");
  const expectedS0 = IngestionProxy.withStickySession(
    EVOMI_PROXY,
    s0.sessionId,
  );
  const expectedS1 = IngestionProxy.withStickySession(
    EVOMI_PROXY,
    s1.sessionId,
  );

  const calls: { url: string; proxy: string | undefined; ua: string | null }[] =
    [];
  let makesAttempts = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      calls.push({
        url,
        proxy: proxyOf(init),
        ua: headerOf(init, "user-agent"),
      });
      if (url === NORTHWEST_ROOT) {
        return new Response(
          envelope(`<a href="${NORTHWEST_MAKES}">Parts</a>`),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        );
      }
      if (url === NORTHWEST_MAKES) {
        makesAttempts += 1;
        if (makesAttempts === 1) {
          return new Response("forbidden", {
            status: 403,
            headers: { "content-type": "text/html; charset=UTF-8" },
          });
        }
        return new Response(
          directory([{ path: MAKE, label: "ACURA", count: MODELS * DONORS }]),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        );
      }
      if (url === NORTHWEST_ORIGIN + MAKE) {
        return new Response(
          directory(
            Array.from({ length: MODELS }, (_, i) => ({
              path: `${MAKE}/M${i}/`,
              label: "M" + i,
              count: DONORS,
            })),
          ),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        );
      }
      throw new Error("Unexpected request " + url);
    },
    { preconnect: originalFetch.preconnect },
  );

  let gateCalls = 0;
  const countingGate = <A, E, R>(request: Effect.Effect<A, E, R>) =>
    Effect.sync(() => {
      gateCalls += 1;
    }).pipe(Effect.andThen(request));

  const result = await BrowserProfiles.withSession(async () => {
    const proxyTransport = northwestProxyTransport(EVOMI_PROXY, {
      createSession: sessionQueue([s1]),
    });
    return Effect.runPromise(
      streamNorthwestInventoryWithRequestGate(
        {
          startCursor: NorthwestCursor.initial,
          maxPages: 3,
          onBatch: () => Effect.void,
        },
        countingGate,
        proxyTransport,
      ),
    );
  }, s0);

  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(3);
  expect(gateCalls).toBe(4);
  expect(calls).toEqual([
    { url: NORTHWEST_ROOT, proxy: expectedS0, ua: s0.profile.userAgent },
    { url: NORTHWEST_MAKES, proxy: expectedS0, ua: s0.profile.userAgent },
    { url: NORTHWEST_MAKES, proxy: expectedS1, ua: s1.profile.userAgent },
    {
      url: NORTHWEST_ORIGIN + MAKE,
      proxy: expectedS1,
      ua: s1.profile.userAgent,
    },
  ]);
  expect(s1.profile.userAgent).not.toBe(s0.profile.userAgent);
});

test("Northwest enforces per-request HTTP 403 retry cap and fails with typed NorthwestProviderError", async () => {
  const s0 = makeTestSession(0.1, "cap00001");
  const s1 = makeTestSession(0.4, "cap00002");
  const s2 = makeTestSession(0.75, "cap00003");
  const proxies: (string | undefined)[] = [];

  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      proxies.push(proxyOf(init));
      return new Response("forbidden", {
        status: 403,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );

  const outcome = await BrowserProfiles.withSession(async () => {
    const proxyTransport = northwestProxyTransport(EVOMI_PROXY, {
      createSession: sessionQueue([s1, s2]),
    });
    return Effect.runPromise(
      Effect.either(fetchNorthwestPage(NORTHWEST_MAKES, gate, proxyTransport)),
    );
  }, s0);

  expect(proxies).toEqual([
    IngestionProxy.withStickySession(EVOMI_PROXY, s0.sessionId),
    IngestionProxy.withStickySession(EVOMI_PROXY, s1.sessionId),
    IngestionProxy.withStickySession(EVOMI_PROXY, s2.sessionId),
  ]);
  expect(proxies).toHaveLength(1 + NORTHWEST_PROXY_403_MAX_RETRIES);
  expect(Either.isLeft(outcome)).toBe(true);
  if (Either.isLeft(outcome)) {
    expect(outcome.left).toBeInstanceOf(NorthwestProviderError);
    expect(outcome.left.message).toContain(
      "Expected complete unredirected Northwest HTTP200 text/html, received 403",
    );
  }
});

test("Northwest enforces per-chunk Evomi rotation cap across pages", async () => {
  const s0 = makeTestSession(0.1, "chk00001");
  const s1 = makeTestSession(0.45, "chk00002");
  const s2 = makeTestSession(0.8, "chk00003");
  const seenUrls: string[] = [];
  const attemptsByUrl = new Map<string, number>();

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      seenUrls.push(url);
      const count = (attemptsByUrl.get(url) ?? 0) + 1;
      attemptsByUrl.set(url, count);
      // Every page returns 403 on its first attempt, then 200 on retry.
      if (count === 1) {
        return new Response("forbidden", {
          status: 403,
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      }
      if (url === NORTHWEST_ROOT) {
        return new Response(
          envelope(`<a href="${NORTHWEST_MAKES}">Parts</a>`),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        );
      }
      if (url === NORTHWEST_MAKES) {
        return new Response(
          directory([{ path: MAKE, label: "ACURA", count: MODELS * DONORS }]),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        );
      }
      throw new Error("Unexpected retry past chunk cap for " + url);
    },
    { preconnect: originalFetch.preconnect },
  );

  const outcome = await BrowserProfiles.withSession(async () => {
    const proxyTransport = northwestProxyTransport(EVOMI_PROXY, {
      maxChunkRotations: 2,
      createSession: sessionQueue([s1, s2]),
    });
    return Effect.runPromise(
      Effect.either(
        streamNorthwestInventoryWithRequestGate(
          {
            startCursor: NorthwestCursor.initial,
            maxPages: 3,
            onBatch: () => Effect.void,
          },
          gate,
          proxyTransport,
        ),
      ),
    );
  }, s0);

  // Page 1 rotated once (2 calls), page 2 rotated once (2 calls), page 3 failed immediately (1 call).
  expect(seenUrls).toEqual([
    NORTHWEST_ROOT,
    NORTHWEST_ROOT,
    NORTHWEST_MAKES,
    NORTHWEST_MAKES,
    NORTHWEST_ORIGIN + MAKE,
  ]);
  expect(Either.isLeft(outcome)).toBe(true);
  if (Either.isLeft(outcome)) {
    expect(outcome.left).toBeInstanceOf(NorthwestProviderError);
    expect(outcome.left.message).toContain(
      "Expected complete unredirected Northwest HTTP200 text/html, received 403",
    );
  }
});

test("Northwest does not rotate or retry on non-403 statuses or non-proxied / non-Evomi transports", async () => {
  const s0 = makeTestSession(0.1, "nof00001");

  for (const status of [404, 429, 500, 503]) {
    let calls = 0;
    globalThis.fetch = Object.assign(
      async () => {
        calls += 1;
        return new Response("error", {
          status,
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      },
      { preconnect: originalFetch.preconnect },
    );

    const outcome = await BrowserProfiles.withSession(async () => {
      const proxyTransport = northwestProxyTransport(EVOMI_PROXY, {
        createSession: sessionQueue([]),
      });
      return Effect.runPromise(
        Effect.either(
          fetchNorthwestPage(NORTHWEST_MAKES, gate, proxyTransport),
        ),
      );
    }, s0);

    expect(calls).toBe(1);
    expect(Either.isLeft(outcome)).toBe(true);
    if (Either.isLeft(outcome)) {
      expect(outcome.left).toBeInstanceOf(NorthwestProviderError);
      expect(outcome.left.message).toContain(
        `Expected complete unredirected Northwest HTTP200 text/html, received ${status}`,
      );
    }
  }

  for (const transportUnderTest of [
    NORTHWEST_NATIVE_TRANSPORT,
    northwestProxyTransport(undefined),
    northwestProxyTransport(OTHER_PROXY),
  ]) {
    let calls = 0;
    globalThis.fetch = Object.assign(
      async () => {
        calls += 1;
        return new Response("forbidden", {
          status: 403,
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      },
      { preconnect: originalFetch.preconnect },
    );

    const outcome = await BrowserProfiles.withSession(
      () =>
        Effect.runPromise(
          Effect.either(
            fetchNorthwestPage(NORTHWEST_MAKES, gate, transportUnderTest),
          ),
        ),
      s0,
    );

    expect(calls).toBe(1);
    expect(Either.isLeft(outcome)).toBe(true);
    if (Either.isLeft(outcome)) {
      expect(outcome.left).toBeInstanceOf(NorthwestProviderError);
      expect(outcome.left.message).toContain(
        "Expected complete unredirected Northwest HTTP200 text/html, received 403",
      );
    }
  }
});

test("Northwest defers instead of retrying HTTP 403 when remaining chunk work cannot fit a retry, preserving validated pages", async () => {
  const s0 = makeTestSession(0.1, "clk00001");
  let makesCalls = 0;

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url === NORTHWEST_ROOT) {
        return new Response(
          envelope(`<a href="${NORTHWEST_MAKES}">Parts</a>`),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        );
      }
      if (url === NORTHWEST_MAKES) {
        makesCalls += 1;
        return new Response("forbidden", {
          status: 403,
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      }
      throw new Error("Unexpected request " + url);
    },
    { preconnect: originalFetch.preconnect },
  );

  // Page 1 takes 115 s (leaving 65 s >= 60 s work reserve so page 2 starts).
  // Page 2 attempt 1 takes 45 s (leaving 20 s < 25.1 s NORTHWEST_PAGE_MS), so
  // the 403 retry defers with allowance and preserves page 1's checkpoint.
  let gateCall = 0;
  const timedGate = <A, E, R>(request: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      gateCall += 1;
      const delay = gateCall === 1 ? "115 seconds" : "45 seconds";
      return request.pipe(Effect.ensuring(Effect.sleep(delay)));
    });

  const outcome = await BrowserProfiles.withSession(() => {
    const proxyTransport = northwestProxyTransport(EVOMI_PROXY, {
      createSession: sessionQueue([]),
    });
    return runWithTestClock(
      streamNorthwestInventoryWithRequestGate(
        {
          startCursor: NorthwestCursor.initial,
          maxPages: 8,
          onBatch: () => Effect.void,
        },
        timedGate,
        proxyTransport,
      ),
    );
  }, s0);

  if (Either.isLeft(outcome)) throw outcome.left;
  expect(makesCalls).toBe(1);
  expect(outcome.right.status).toBe("paused");
  expect(outcome.right.pagesProcessed).toBe(1);
  expect(outcome.right.cursor.phase).toBe("directory");
  expect(
    durableSourceChunkProgressError(NorthwestCursor.initial, outcome.right),
  ).toBeNull();
});
