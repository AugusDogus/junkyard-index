import { afterEach, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { BrowserProfiles, type CrawlSessionState } from "./browser-profiles";
import { DocumentTransport } from "./document-transport";
import { IngestionProxy } from "./ingestion-proxy";
import {
  SIX03_PROXY_403_MAX_RETRIES,
  fetchSix03Page,
  Six03ProviderError,
  Six03TransientFailure,
  six03ProxyTransport,
} from "./six03-client";
import { SIX03_CATALOG, SIX03_CONTACT } from "./six03-yard-metadata";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;

test("Six03 preserves the HTTP refusal when unread-body cleanup also fails", async () => {
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      throw new Error("cleanup transport failed");
    },
  });
  globalThis.fetch = Object.assign(
    async () =>
      new Response(stream, {
        status: 302,
        headers: { "content-type": "text/html" },
      }),
    { preconnect: original.preconnect },
  );
  const result = await Effect.runPromise(
    Effect.either(fetchSix03Page(SIX03_CATALOG, gate)),
  );
  expect(result._tag).toBe("Left");
  if (result._tag !== "Left")
    throw new Error("Refused response unexpectedly succeeded");
  expect(result.left.message).toContain("received 302");
  expect(result.left.message).toContain("body also failed");
  const cause = result.left.cause;
  expect(cause).toBeInstanceOf(AggregateError);
  if (!(cause instanceof AggregateError))
    throw new Error("Missing original and cleanup error causes");
  expect(cause.errors).toHaveLength(2);
  expect(cause.errors[1]).toBeInstanceOf(Error);
});

test("Six03 interruption aborts transport and releases a stalled body reader before returning", async () => {
  const signals: AbortSignal[] = [];
  let announce = () => {};
  const fetched = new Promise<void>((resolve) => {
    announce = resolve;
  });
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal;
      if (!signal) throw new Error("Missing source cancellation signal");
      signals.push(signal);
      announce();
      return new Response(stream, { headers: { "content-type": "text/html" } });
    },
    { preconnect: original.preconnect },
  );
  const fiber = Effect.runFork(fetchSix03Page(SIX03_CATALOG, gate));
  await fetched;
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(signals[0]?.aborted).toBe(true);
  expect(cancelled).toBe(true);
  expect(stream.locked).toBe(false);
});

test("Six03 interruption aborts a pending header request without retry", async () => {
  let announce = () => {};
  const fetched = new Promise<void>((resolve) => {
    announce = resolve;
  });
  let cancelled = false;
  let requests = 0;
  globalThis.fetch = Object.assign(
    (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests++;
      const signal = init?.signal;
      if (!signal) throw new Error("Missing source cancellation signal");
      announce();
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            reject(signal.reason);
          },
          { once: true },
        ),
      );
    },
    { preconnect: original.preconnect },
  );
  const fiber = Effect.runFork(fetchSix03Page(SIX03_CATALOG, gate));
  await fetched;
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(cancelled).toBe(true);
  expect(requests).toBe(1);
});

test("Six03 cancels unread bodies when refusing redirect, partial or foreign MIME responses", async () => {
  const envelopes: ResponseInit[] = [
    { status: 302, headers: { "content-type": "text/html" } },
    {
      status: 200,
      headers: { "content-type": "text/html", "content-range": "bytes0-2/9" },
    },
    { status: 200, headers: { "content-type": "application/json" } },
  ];
  for (const envelope of envelopes) {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = Object.assign(
      async () => new Response(stream, envelope),
      { preconnect: original.preconnect },
    );
    await expect(
      Effect.runPromise(fetchSix03Page(SIX03_CATALOG, gate)),
    ).rejects.toThrow("Expected complete");
    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  }
});

test("Six03 cancels streaming bodies at the actual 2 MiB boundary without retry", async () => {
  let pulls = 0;
  let cancelled = false;
  let requests = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(1024 * 1024).fill(65));
      if (pulls === 8) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return new Response(stream, { headers: { "content-type": "text/html" } });
    },
    { preconnect: original.preconnect },
  );
  await expect(
    Effect.runPromise(fetchSix03Page(SIX03_CATALOG, gate)),
  ).rejects.toThrow("exceeds 2 MiB");
  expect(requests).toBe(1);
  expect(cancelled).toBe(true);
  expect(pulls).toBeLessThan(6);
});

test("Six03 refuses redirects, partial bodies, foreign MIME and malformed UTF-8 without retry", async () => {
  const responses = [
    new Response("moved", {
      status: 302,
      headers: { location: "https://example.com" },
    }),
    new Response("partial", {
      status: 200,
      headers: { "content-type": "text/html", "content-range": "bytes0-7/99" },
    }),
    new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
    new Response("short", {
      status: 200,
      headers: { "content-type": "text/html", "content-length": "100" },
    }),
    new Response(new Uint8Array([255]), {
      status: 200,
      headers: { "content-type": "text/html" },
    }),
  ];
  for (const response of responses) {
    let requests = 0;
    globalThis.fetch = Object.assign(
      async () => {
        requests++;
        return response;
      },
      { preconnect: original.preconnect },
    );
    await expect(
      Effect.runPromise(fetchSix03Page(SIX03_CATALOG, gate)),
    ).rejects.toThrow("prior inventory is preserved");
    expect(requests).toBe(1);
  }
});

test("Six03 does not fetch images, invented listings, queries or foreign routes", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return new Response("unexpected");
    },
    { preconnect: original.preconnect },
  );
  for (const url of [
    "https://603autosalvage.com/inventory/",
    "https://603autosalvage.com/wp-content/uploads/2026/03/donor.jpg",
    "https://example.com/parts/",
    "https://603autosalvage.com/parts-vehicles/2020-honda-civic/?all=1",
  ])
    await expect(Effect.runPromise(fetchSix03Page(url, gate))).rejects.toThrow(
      "outside the finite",
    );
  expect(requests).toBe(0);
});

test("Six03 classifies timeouts, HTTP 5xx and HTTP 429 as Six03TransientFailure while non-transient refusals stay Six03ProviderError", async () => {
  globalThis.fetch = Object.assign(
    async () =>
      new Response("upstream error", {
        status: 503,
        headers: { "content-type": "text/html" },
      }),
    { preconnect: original.preconnect },
  );
  const res503 = await Effect.runPromise(
    Effect.either(fetchSix03Page(SIX03_CATALOG, gate)),
  );
  expect(res503._tag).toBe("Left");
  if (res503._tag === "Left") {
    expect(res503.left).toBeInstanceOf(Six03TransientFailure);
    if (res503.left instanceof Six03TransientFailure) {
      expect(res503.left.rateLimited).toBeNull();
    }
  }

  globalThis.fetch = Object.assign(
    async () =>
      new Response("slow down", {
        status: 429,
        headers: { "content-type": "text/html", "retry-after": "120" },
      }),
    { preconnect: original.preconnect },
  );
  const res429 = await Effect.runPromise(
    Effect.either(fetchSix03Page(SIX03_CATALOG, gate)),
  );
  expect(res429._tag).toBe("Left");
  if (res429._tag === "Left") {
    expect(res429.left).toBeInstanceOf(Six03TransientFailure);
    if (res429.left instanceof Six03TransientFailure) {
      expect(res429.left.rateLimited?.retryAfterMs).toBe(120_000);
    }
  }

  globalThis.fetch = Object.assign(
    async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    { preconnect: original.preconnect },
  );
  const resTimeout = await Effect.runPromise(
    Effect.either(fetchSix03Page(SIX03_CATALOG, gate)),
  );
  expect(resTimeout._tag).toBe("Left");
  if (resTimeout._tag === "Left") {
    expect(resTimeout.left).toBeInstanceOf(Six03TransientFailure);
  }

  globalThis.fetch = Object.assign(
    async () =>
      new Response("forbidden", {
        status: 403,
        headers: {
          "content-type": "text/html",
          server: "cloudflare",
          "cf-ray": "a6f78c683d435008-IAD",
          "cf-mitigated": "challenge",
        },
      }),
    { preconnect: original.preconnect },
  );
  const res403 = await Effect.runPromise(
    Effect.either(fetchSix03Page(SIX03_CATALOG, gate)),
  );
  expect(res403._tag).toBe("Left");
  if (res403._tag === "Left") {
    expect(res403.left).toBeInstanceOf(Six03ProviderError);
    expect(res403.left.message).toContain("server=cloudflare");
    expect(res403.left.message).toContain("cf-ray=a6f78c683d435008-IAD");
    expect(res403.left.message).toContain("cf-mitigated=challenge");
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

test("Six03 rotates Evomi sticky session and browser profile on HTTP 403 without Retry-After and keeps the rotated session", async () => {
  const s0 = makeTestSession(0.05, "init0001");
  const s1 = makeTestSession(0.85, "rot00001");
  const seen: { url: string; proxy: string | undefined; ua: string | null }[] =
    [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const proxy = proxyOf(init);
      seen.push({ url, proxy, ua: headerOf(init, "user-agent") });
      if (
        proxy === IngestionProxy.withStickySession(EVOMI_PROXY, s0.sessionId)
      ) {
        return new Response("<title>Just a moment...</title>", {
          status: 403,
          headers: {
            "content-type": "text/html",
            server: "cloudflare",
            "cf-ray": "ray-403-1-IAD",
            "cf-mitigated": "challenge",
          },
        });
      }
      return new Response("<html><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
    { preconnect: original.preconnect },
  );

  const [first, second] = await BrowserProfiles.withSession(async () => {
    const transport = six03ProxyTransport(EVOMI_PROXY, {
      createSession: sessionQueue([s1]),
    });
    const page1 = await Effect.runPromise(
      fetchSix03Page(SIX03_CONTACT, gate, transport),
    );
    const page2 = await Effect.runPromise(
      fetchSix03Page(SIX03_CATALOG, gate, transport),
    );
    return [page1, page2] as const;
  }, s0);

  expect(first).toContain("ok");
  expect(second).toContain("ok");
  expect(seen).toEqual([
    {
      url: SIX03_CONTACT,
      proxy: IngestionProxy.withStickySession(EVOMI_PROXY, s0.sessionId),
      ua: s0.profile.userAgent,
    },
    {
      url: SIX03_CONTACT,
      proxy: IngestionProxy.withStickySession(EVOMI_PROXY, s1.sessionId),
      ua: s1.profile.userAgent,
    },
    {
      url: SIX03_CATALOG,
      proxy: IngestionProxy.withStickySession(EVOMI_PROXY, s1.sessionId),
      ua: s1.profile.userAgent,
    },
  ]);
});

test("Six03 bounds per-page Evomi 403 rotations and surfaces Cloudflare diagnostics when every peer refuses", async () => {
  const s0 = makeTestSession(0.05, "bnd00000");
  const s1 = makeTestSession(0.45, "bnd00001");
  const s2 = makeTestSession(0.85, "bnd00002");
  const seenProxies: (string | undefined)[] = [];

  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      seenProxies.push(proxyOf(init));
      return new Response("<title>Just a moment...</title>", {
        status: 403,
        headers: {
          "content-type": "text/html",
          server: "cloudflare",
          "cf-ray": `ray-${seenProxies.length}-IAD`,
          "cf-mitigated": "challenge",
        },
      });
    },
    { preconnect: original.preconnect },
  );

  const outcome = await BrowserProfiles.withSession(async () => {
    const transport = six03ProxyTransport(EVOMI_PROXY, {
      createSession: sessionQueue([s1, s2]),
    });
    return Effect.runPromise(
      Effect.either(fetchSix03Page(SIX03_CATALOG, gate, transport)),
    );
  }, s0);

  expect(seenProxies).toEqual([
    IngestionProxy.withStickySession(EVOMI_PROXY, s0.sessionId),
    IngestionProxy.withStickySession(EVOMI_PROXY, s1.sessionId),
    IngestionProxy.withStickySession(EVOMI_PROXY, s2.sessionId),
  ]);
  expect(seenProxies).toHaveLength(SIX03_PROXY_403_MAX_RETRIES + 1);
  expect(outcome._tag).toBe("Left");
  if (outcome._tag === "Left") {
    expect(outcome.left).toBeInstanceOf(Six03ProviderError);
    expect(outcome.left.message).toContain("received 403");
    expect(outcome.left.message).toContain("server=cloudflare");
    expect(outcome.left.message).toContain("cf-ray=ray-3-IAD");
    expect(outcome.left.message).toContain("cf-mitigated=challenge");
  }
});

test("Six03 does not rotate Evomi session on HTTP 403 with Retry-After, non-403 statuses, or non-Evomi/direct transports", async () => {
  const s0 = makeTestSession(0.1, "norot001");

  let calls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      calls += 1;
      return new Response("blocked", {
        status: 403,
        headers: {
          "content-type": "text/html",
          "retry-after": "60",
          server: "cloudflare",
          "cf-ray": "ray-ra-IAD",
        },
      });
    },
    { preconnect: original.preconnect },
  );
  const retryAfterOutcome = await BrowserProfiles.withSession(async () => {
    const transport = six03ProxyTransport(EVOMI_PROXY, {
      createSession: sessionQueue([]),
    });
    return Effect.runPromise(
      Effect.either(fetchSix03Page(SIX03_CATALOG, gate, transport)),
    );
  }, s0);
  expect(calls).toBe(1);
  expect(retryAfterOutcome._tag).toBe("Left");
  if (retryAfterOutcome._tag === "Left") {
    expect(retryAfterOutcome.left).toBeInstanceOf(Six03ProviderError);
    expect(retryAfterOutcome.left.message).toContain('Retry-After "60"');
    expect(retryAfterOutcome.left.message).toContain("cf-ray=ray-ra-IAD");
  }

  for (const status of [404, 429, 500, 503]) {
    calls = 0;
    globalThis.fetch = Object.assign(
      async () => {
        calls += 1;
        return new Response("err", {
          status,
          headers: { "content-type": "text/html", server: "cloudflare" },
        });
      },
      { preconnect: original.preconnect },
    );
    const outcome = await BrowserProfiles.withSession(async () => {
      const transport = six03ProxyTransport(EVOMI_PROXY, {
        createSession: sessionQueue([]),
      });
      return Effect.runPromise(
        Effect.either(fetchSix03Page(SIX03_CATALOG, gate, transport)),
      );
    }, s0);
    expect(calls).toBe(1);
    expect(outcome._tag).toBe("Left");
  }

  for (const transportUnderTest of [
    DocumentTransport.nativeLazy,
    six03ProxyTransport(undefined),
    six03ProxyTransport(OTHER_PROXY),
  ]) {
    calls = 0;
    globalThis.fetch = Object.assign(
      async () => {
        calls += 1;
        return new Response("forbidden", {
          status: 403,
          headers: { "content-type": "text/html" },
        });
      },
      { preconnect: original.preconnect },
    );
    const outcome = await BrowserProfiles.withSession(
      () =>
        Effect.runPromise(
          Effect.either(
            fetchSix03Page(SIX03_CATALOG, gate, transportUnderTest),
          ),
        ),
      s0,
    );
    expect(calls).toBe(1);
    expect(outcome._tag).toBe("Left");
  }
});

test("Six03 redacts proxy credentials from surfaced errors", async () => {
  const s0 = makeTestSession(0.1, "red00001");
  const leakyTransport = {
    lease: Effect.void,
    open: Effect.succeed(async () => {
      throw new Error(
        `Proxy tunnel failed via ${IngestionProxy.withStickySession(EVOMI_PROXY, s0.sessionId)}`,
      );
    }),
  };
  const outcome = await Effect.runPromise(
    Effect.either(fetchSix03Page(SIX03_CATALOG, gate, leakyTransport)),
  );
  expect(outcome._tag).toBe("Left");
  if (outcome._tag === "Left") {
    expect(outcome.left.message).not.toContain("secretPass");
    expect(outcome.left.message).not.toContain("evomiuser");
    expect(outcome.left.message).toContain("***:***@");
  }
});
