import { afterEach, expect, test } from "bun:test";
import { Effect, Either, Fiber, TestClock, TestContext } from "effect";
import { BrowserProfiles, type CrawlSessionState } from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import { Six03ProviderError, six03ProxyTransport } from "./six03-client";
import { streamSix03InventoryWithRequestGate } from "./six03-connector";
import { documents, gate, original } from "./six03-connector-test-support";
import { SIX03_CATALOG, SIX03_CONTACT } from "./six03-yard-metadata";

afterEach(() => {
  globalThis.fetch = original;
});

const EVOMI_PROXY =
  "http://evomiuser:secretPass_country-US@core-residential.evomi.com:1000";

function proxyOf(init?: RequestInit): string | undefined {
  if (!init || !("proxy" in init)) return undefined;
  return typeof init.proxy === "string" ? init.proxy : undefined;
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

test("603 rotates Evomi sticky session mid-chunk on HTTP 403 and finishes remaining pages on the new session", async () => {
  const s0 = makeTestSession(0.05, "chk00000");
  const s1 = makeTestSession(0.85, "chk00001");
  const seen: { url: string; proxy: string | undefined }[] = [];

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const proxy = proxyOf(init);
      seen.push({ url, proxy });
      if (
        url === SIX03_CATALOG &&
        proxy === IngestionProxy.withStickySession(EVOMI_PROXY, s0.sessionId)
      ) {
        return new Response("<title>Just a moment...</title>", {
          status: 403,
          headers: {
            "content-type": "text/html",
            server: "cloudflare",
            "cf-ray": "ray-midchunk-IAD",
            "cf-mitigated": "challenge",
          },
        });
      }
      const html = documents.get(url);
      if (!html) throw new Error("Unexpected native GET " + url);
      return new Response(html, {
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
    { preconnect: original.preconnect },
  );

  const result = await BrowserProfiles.withSession(async () => {
    const transport = six03ProxyTransport(EVOMI_PROXY, {
      createSession: sessionQueue([s1]),
    });
    return Effect.runPromise(
      streamSix03InventoryWithRequestGate(
        { maxPages: 3, onBatch: () => Effect.void },
        gate,
        transport,
      ),
    );
  }, s0);

  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(3);
  expect(result.cursor.phase).toBe("details");
  expect(seen.map((entry) => entry.proxy)).toEqual([
    IngestionProxy.withStickySession(EVOMI_PROXY, s0.sessionId),
    IngestionProxy.withStickySession(EVOMI_PROXY, s0.sessionId),
    IngestionProxy.withStickySession(EVOMI_PROXY, s1.sessionId),
    IngestionProxy.withStickySession(EVOMI_PROXY, s1.sessionId),
  ]);
});

test("603 enforces the per-chunk Evomi 403 rotation cap and fails closed once exhausted", async () => {
  const s0 = makeTestSession(0.05, "cap00000");
  const s1 = makeTestSession(0.45, "cap00001");
  const s2 = makeTestSession(0.85, "cap00002");
  const seenUrls: string[] = [];

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const proxy = proxyOf(init);
      seenUrls.push(url);
      const isRefused =
        (url === SIX03_CONTACT &&
          proxy ===
            IngestionProxy.withStickySession(EVOMI_PROXY, s0.sessionId)) ||
        (url === SIX03_CATALOG &&
          proxy ===
            IngestionProxy.withStickySession(EVOMI_PROXY, s1.sessionId)) ||
        (url !== SIX03_CONTACT && url !== SIX03_CATALOG);
      if (isRefused) {
        return new Response("forbidden", {
          status: 403,
          headers: {
            "content-type": "text/html",
            server: "cloudflare",
            "cf-ray": "ray-cap-IAD",
            "cf-mitigated": "challenge",
          },
        });
      }
      const html = documents.get(url);
      if (!html) throw new Error("Unexpected native GET " + url);
      return new Response(html, {
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
    { preconnect: original.preconnect },
  );

  const outcome = await BrowserProfiles.withSession(async () => {
    const transport = six03ProxyTransport(EVOMI_PROXY, {
      maxChunkRotations: 2,
      createSession: sessionQueue([s1, s2]),
    });
    return Effect.runPromise(
      Effect.either(
        streamSix03InventoryWithRequestGate(
          { maxPages: 3, onBatch: () => Effect.void },
          gate,
          transport,
        ),
      ),
    );
  }, s0);

  // Page 1 rotated once (2 calls), page 2 rotated once (2 calls), page 3 failed immediately (1 call).
  expect(seenUrls).toHaveLength(5);
  expect(seenUrls.slice(0, 4)).toEqual([
    SIX03_CONTACT,
    SIX03_CONTACT,
    SIX03_CATALOG,
    SIX03_CATALOG,
  ]);
  expect(Either.isLeft(outcome)).toBe(true);
  if (Either.isLeft(outcome)) {
    expect(outcome.left).toBeInstanceOf(Six03ProviderError);
    expect(outcome.left.message).toContain("received 403");
    expect(outcome.left.message).toContain("cf-ray=ray-cap-IAD");
  }
});

test("603 pauses with validated progress instead of retrying HTTP 403 when remaining chunk work cannot fit a rotated retry", async () => {
  const s0 = makeTestSession(0.05, "clk00000");
  let catalogCalls = 0;

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url === SIX03_CATALOG) {
        catalogCalls += 1;
        return new Response("forbidden", {
          status: 403,
          headers: {
            "content-type": "text/html",
            server: "cloudflare",
            "cf-ray": "ray-clk-IAD",
            "cf-mitigated": "challenge",
          },
        });
      }
      const html = documents.get(url);
      if (!html) throw new Error("Unexpected native GET " + url);
      return new Response(html, {
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
    { preconnect: original.preconnect },
  );

  // First page consumes 150 s of the 180 s chunk work allowance, leaving 30 s,
  // which cannot fit a 35 s rotated retry + 10 s completion reserve.
  let gateCalls = 0;
  const slowGate = <A, E, R>(request: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      gateCalls += 1;
      const delay = gateCalls === 1 ? "150 seconds" : "0 millis";
      return request.pipe(Effect.ensuring(Effect.sleep(delay)));
    });

  const outcome = await BrowserProfiles.withSession(
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const transport = six03ProxyTransport(EVOMI_PROXY, {
            createSession: sessionQueue([]),
          });
          const fiber = yield* Effect.fork(
            Effect.either(
              streamSix03InventoryWithRequestGate(
                { maxPages: 3, retryDelayMs: 0, onBatch: () => Effect.void },
                slowGate,
                transport,
              ),
            ),
          );
          while (fiber.unsafePoll() === null) {
            yield* TestClock.adjust("5 seconds");
          }
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      ),
    s0,
  );

  expect(catalogCalls).toBe(1);
  expect(Either.isRight(outcome)).toBe(true);
  if (Either.isRight(outcome)) {
    expect(outcome.right.status).toBe("paused");
    expect(outcome.right.pagesProcessed).toBe(1);
    expect(outcome.right.cursor.phase).toBe("catalog");
  }
});
