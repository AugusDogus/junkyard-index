import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { Cause, Effect, Exit } from "effect";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { BrowserProfiles } from "./browser-profiles";
import {
  HARRYS_PROXY_ROTATIONS_PER_CHUNK,
  HARRYS_PROXY_ROTATIONS_PER_PAGE,
  HarrysProviderError,
  readHarrysPage,
  resetHarrysSessionForTest,
} from "./harrys-client";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { HARRYS_OWNER, harrysPageUrl } from "./harrys-yard-metadata";
import { harrysChallengeCookie } from "./harrys-challenge";

const TEST_EVOMI_PROXY =
  "http://evomi_user:evomiSecret99_country-US@core-residential.evomi.com:1000";
const savedIngestionProxyUrl = process.env.INGESTION_PROXY_URL;

function proxyOf(init?: RequestInit): string | undefined {
  if (!init || !("proxy" in init)) return undefined;
  return typeof init.proxy === "string" ? init.proxy : undefined;
}

beforeEach(() => {
  delete process.env.INGESTION_PROXY_URL;
  resetHarrysSessionForTest();
});

afterEach(() => {
  if (savedIngestionProxyUrl === undefined) {
    delete process.env.INGESTION_PROXY_URL;
  } else {
    process.env.INGESTION_PROXY_URL = savedIngestionProxyUrl;
  }
  resetHarrysSessionForTest();
});
const nativeFetch = globalThis.fetch;
const fetchImplementation = (
  run: (url: URL | RequestInfo, init?: RequestInit) => Promise<Response>,
) => Object.assign(run, { preconnect: nativeFetch.preconnect });
const samples = z
  .record(z.string())
  .parse(
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL("./harrys-test-fixtures/samples.json.gz", import.meta.url),
        ),
      ).toString(),
    ),
  );
const raw = (name: string) => {
  const value = samples[name];
  if (!value) throw new Error("Missing fixture " + name);
  return value;
};
test("Harry's follows one known cookie challenge with the same User-Agent and returns the complete bounded response", async () => {
  let requests = 0;
  const requestsSeen: RequestInit[] = [];
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(async (_url, init) => {
      requestsSeen.push(init ?? {});
      return new Response(requests++ === 0 ? raw("challenge") : raw("first"), {
        status: requests === 1 ? 307 : 200,
        headers: { "content-type": "text/html" },
      });
    }),
  );
  try {
    const result = await Effect.runPromise(
      readHarrysPage(harrysPageUrl(0), (e) => e),
    );
    expect(result).toBe(raw("first"));
    expect(requests).toBe(2);
    expect(new Headers(requestsSeen[0]?.headers).get("User-Agent")).toBe(
      "Mozilla/5.0",
    );
    expect(new Headers(requestsSeen[1]?.headers).get("Cookie")).toBe(
      harrysChallengeCookie(raw("challenge")),
    );
  } finally {
    mock.mockRestore();
  }
});
test("Harry's rejects changed challenges and challenged retries with a clear recovery error", async () => {
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(
      async () =>
        new Response(raw("challenge"), {
          status: 307,
          headers: { "content-type": "text/html" },
        }),
    ),
  );
  try {
    await expect(
      Effect.runPromise(readHarrysPage(harrysPageUrl(0), (e) => e)),
    ).rejects.toThrow("Cookie retry remained challenged");
    expect(mock).toHaveBeenCalledTimes(2);
  } finally {
    mock.mockRestore();
  }
});
test("Harry's rejects partial responses and foreign scope before parsing inventory", async () => {
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(
      async () =>
        new Response(raw("first"), {
          status: 206,
          headers: {
            "content-type": "text/html",
            "content-range": "bytes 0-100/200",
          },
        }),
    ),
  );
  try {
    await expect(
      Effect.runPromise(readHarrysPage(harrysPageUrl(0), (e) => e)),
    ).rejects.toThrow("HTTP206");
    await expect(
      Effect.runPromise(readHarrysPage("https://foreign.test/", (e) => e)),
    ).rejects.toThrow("outside");
    expect(mock).toHaveBeenCalledTimes(1);
  } finally {
    mock.mockRestore();
  }
});

test("Harry's retries transient HTTP 5xx responses before succeeding", async () => {
  let calls = 0;
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(async () => {
      calls++;
      if (calls === 1) {
        return new Response("bad gateway", {
          status: 502,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(raw("first"), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }),
  );
  try {
    const result = await Effect.runPromise(
      readHarrysPage(harrysPageUrl(0), (e) => e, 0),
    );
    expect(result).toBe(raw("first"));
    expect(calls).toBe(2);
  } finally {
    mock.mockRestore();
  }
});

test("Harry's clears stale Sucuri cookie on HTTP 403 and recovers once via fresh challenge", async () => {
  let calls = 0;
  const cookiesSeen: (string | null)[] = [];
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(async (_url, init) => {
      cookiesSeen.push(new Headers(init?.headers).get("Cookie"));
      calls++;
      // Call 1: seed initial cookie via 307
      if (calls === 1) {
        return new Response(raw("challenge"), {
          status: 307,
          headers: { "content-type": "text/html" },
        });
      }
      // Call 2: page 0 succeeds with cookie
      if (calls === 2) {
        return new Response(raw("first"), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      // Call 3: page 103 rejects stale cookie with HTTP 403
      if (calls === 3) {
        return new Response("Access Denied", {
          status: 403,
          headers: {
            "content-type": "text/html",
            server: "Sucuri/Cloudproxy",
          },
        });
      }
      // Call 4: retry without stale cookie gets fresh 307 challenge
      if (calls === 4) {
        return new Response(raw("challenge"), {
          status: 307,
          headers: { "content-type": "text/html" },
        });
      }
      // Call 5: retry with refreshed cookie succeeds
      return new Response(raw("first"), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }),
  );
  try {
    await Effect.runPromise(readHarrysPage(harrysPageUrl(0), (e) => e, 0));
    const page103 = await Effect.runPromise(
      readHarrysPage(harrysPageUrl(103), (e) => e, 0),
    );
    expect(page103).toBe(raw("first"));
    expect(calls).toBe(5);
    expect(cookiesSeen[2]).toBe(harrysChallengeCookie(raw("challenge")));
    expect(cookiesSeen[3]).toBeNull();
    expect(cookiesSeen[4]).toBe(harrysChallengeCookie(raw("challenge")));
  } finally {
    mock.mockRestore();
  }
});

test("Harry's defers persistent mid-crawl HTTP 403 and any HTTP 429 while failing fast on initial-page HTTP 403", async () => {
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(async (input) => {
      const url = String(input);
      if (url === HARRYS_OWNER) {
        return new Response("Access Denied", {
          status: 403,
          headers: {
            "content-type": "text/html",
            server: "Sucuri/Cloudproxy",
            "x-sucuri-id": "12001",
          },
        });
      }
      if (url === harrysPageUrl(0)) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: {
            "content-type": "text/html",
            "retry-after": "300",
          },
        });
      }
      return new Response("Access Denied", {
        status: 403,
        headers: {
          "content-type": "text/html",
          server: "Sucuri/Cloudproxy",
        },
      });
    }),
  );
  try {
    // Initial owner page HTTP 403 fails fast with diagnostics (no deferral loop).
    const ownerExit = await Effect.runPromiseExit(
      readHarrysPage(HARRYS_OWNER, (e) => e, 0),
    );
    expect(Exit.isFailure(ownerExit)).toBe(true);
    if (Exit.isFailure(ownerExit)) {
      const failure = Cause.squash(ownerExit.cause);
      expect(failure).toBeInstanceOf(HarrysProviderError);
      expect(ProviderChunkClock.deferralOf(failure)).toBeNull();
      expect((failure as Error).message).toContain("HTTP403");
      expect((failure as Error).message).toContain("server=Sucuri/Cloudproxy");
    }

    // Mid-crawl page 103 HTTP 403 defers cleanly to preserve checkpoint.
    const midExit = await Effect.runPromiseExit(
      readHarrysPage(harrysPageUrl(103), (e) => e, 0),
    );
    expect(Exit.isFailure(midExit)).toBe(true);
    if (Exit.isFailure(midExit)) {
      const failure = Cause.squash(midExit.cause);
      expect(failure).toBeInstanceOf(ProviderRefusedDeferred);
      const deferral = ProviderChunkClock.deferralOf(failure);
      expect(ProviderChunkClock.cooldownOf(deferral!)).toEqual({
        delayMs: 10 * 60_000,
        doubling: true,
        limitMs: 60 * 60_000,
        retryAfterMs: 0,
      });
    }

    // HTTP 429 on any page defers and honors Retry-After.
    const rateLimitExit = await Effect.runPromiseExit(
      readHarrysPage(harrysPageUrl(0), (e) => e, 0),
    );
    expect(Exit.isFailure(rateLimitExit)).toBe(true);
    if (Exit.isFailure(rateLimitExit)) {
      const failure = Cause.squash(rateLimitExit.cause);
      expect(failure).toBeInstanceOf(ProviderRefusedDeferred);
      const deferral = ProviderChunkClock.deferralOf(failure);
      expect(ProviderChunkClock.cooldownOf(deferral!)?.retryAfterMs).toBe(
        300_000,
      );
    }
  } finally {
    mock.mockRestore();
  }
});

test("Harry's routes via IngestionProxy.stickyFromEnv, binds Sucuri cookies to the active sticky session, and stays direct when unset", async () => {
  const seen: {
    url: string;
    proxy: string | undefined;
    cookie: string | null;
  }[] = [];
  const challenge1 = harrysChallengeCookie(raw("challenge"));
  const challenge2 = harrysChallengeCookie(raw("challenge2"));
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(async (input, init) => {
      const url = String(input);
      const proxy = proxyOf(init);
      const cookie = new Headers(init?.headers).get("Cookie");
      seen.push({ url, proxy, cookie });

      if (proxy?.includes("_session-chunk111@")) {
        if (cookie === null) {
          return new Response(raw("challenge"), {
            status: 307,
            headers: { "content-type": "text/html" },
          });
        }
        expect(cookie).toBe(challenge1);
        return new Response(
          url === HARRYS_OWNER ? raw("owner") : raw("first"),
          {
            status: 200,
            headers: { "content-type": "text/html" },
          },
        );
      }

      if (proxy?.includes("_session-chunk222@")) {
        if (cookie === null) {
          return new Response(raw("challenge2"), {
            status: 307,
            headers: { "content-type": "text/html" },
          });
        }
        expect(cookie).toBe(challenge2);
        return new Response(raw("first"), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      return new Response(raw("first"), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }),
  );

  try {
    process.env.INGESTION_PROXY_URL = TEST_EVOMI_PROXY;
    const baseProfile = BrowserProfiles.generate(() => 0.1);

    await BrowserProfiles.withSession(
      async () => {
        expect(
          await Effect.runPromise(readHarrysPage(HARRYS_OWNER, (e) => e, 0)),
        ).toBe(raw("owner"));
        expect(
          await Effect.runPromise(
            readHarrysPage(harrysPageUrl(0), (e) => e, 0),
          ),
        ).toBe(raw("first"));
      },
      { profile: baseProfile, sessionId: "chunk111" },
    );

    await BrowserProfiles.withSession(
      async () => {
        expect(
          await Effect.runPromise(
            readHarrysPage(harrysPageUrl(1), (e) => e, 0),
          ),
        ).toBe(raw("first"));
      },
      { profile: baseProfile, sessionId: "chunk222" },
    );

    delete process.env.INGESTION_PROXY_URL;
    expect(
      await Effect.runPromise(readHarrysPage(harrysPageUrl(0), (e) => e, 0)),
    ).toBe(raw("first"));

    expect(seen).toEqual([
      {
        url: HARRYS_OWNER,
        proxy:
          "http://evomi_user:evomiSecret99_country-US_session-chunk111@core-residential.evomi.com:1000/",
        cookie: null,
      },
      {
        url: HARRYS_OWNER,
        proxy:
          "http://evomi_user:evomiSecret99_country-US_session-chunk111@core-residential.evomi.com:1000/",
        cookie: challenge1,
      },
      {
        url: harrysPageUrl(0),
        proxy:
          "http://evomi_user:evomiSecret99_country-US_session-chunk111@core-residential.evomi.com:1000/",
        cookie: challenge1,
      },
      {
        url: harrysPageUrl(1),
        proxy:
          "http://evomi_user:evomiSecret99_country-US_session-chunk222@core-residential.evomi.com:1000/",
        cookie: null,
      },
      {
        url: harrysPageUrl(1),
        proxy:
          "http://evomi_user:evomiSecret99_country-US_session-chunk222@core-residential.evomi.com:1000/",
        cookie: challenge2,
      },
      {
        url: harrysPageUrl(0),
        proxy: undefined,
        cookie: null,
      },
    ]);

    // Outside BrowserProfiles.withSession, INGESTION_PROXY_URL still pins a
    // stable sticky session ID across requests so Sucuri cookies match the IP.
    seen.length = 0;
    process.env.INGESTION_PROXY_URL = TEST_EVOMI_PROXY;
    expect(
      await Effect.runPromise(readHarrysPage(harrysPageUrl(0), (e) => e, 0)),
    ).toBe(raw("first"));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.proxy).toMatch(
      /^http:\/\/evomi_user:evomiSecret99_country-US_session-[a-z0-9]{8}@core-residential\.evomi\.com:1000\/$/,
    );
  } finally {
    mock.mockRestore();
  }
});

test("Harry's rotates to a fresh sticky Evomi session and clears stale cookie on HTTP 403 without Retry-After, then keeps it", async () => {
  const seen: {
    url: string;
    proxy: string | undefined;
    cookie: string | null;
  }[] = [];
  const challenge1 = harrysChallengeCookie(raw("challenge"));
  const challenge2 = harrysChallengeCookie(raw("challenge2"));
  const initialProxy =
    "http://evomi_user:evomiSecret99_country-US_session-init0001@core-residential.evomi.com:1000/";
  let nextRotation = 0;
  const generateSessionId = () => `rot0000${++nextRotation}`;

  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(async (input, init) => {
      const url = String(input);
      const proxy = proxyOf(init);
      const cookie = new Headers(init?.headers).get("Cookie");
      seen.push({ url, proxy, cookie });

      if (url === harrysPageUrl(0) && proxy?.includes("_session-init0001@")) {
        return cookie === null
          ? new Response(raw("challenge"), {
              status: 307,
              headers: { "content-type": "text/html" },
            })
          : new Response(raw("first"), {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      }

      if (proxy?.includes("_session-init0001@")) {
        return new Response("Access Denied", {
          status: 403,
          headers: {
            "content-type": "text/html",
            server: "cloudflare",
            "x-sucuri-block": "GEO02",
          },
        });
      }

      if (proxy?.includes("_session-rot00001@")) {
        return cookie === null
          ? new Response(raw("challenge2"), {
              status: 307,
              headers: { "content-type": "text/html" },
            })
          : new Response(raw("first"), {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      }

      throw new Error(`Unexpected proxy ${proxy}`);
    }),
  );

  try {
    const opts = { proxy: initialProxy, generateSessionId };
    expect(
      await Effect.runPromise(
        readHarrysPage(harrysPageUrl(0), (e) => e, 0, opts),
      ),
    ).toBe(raw("first"));
    expect(
      await Effect.runPromise(
        readHarrysPage(harrysPageUrl(103), (e) => e, 0, opts),
      ),
    ).toBe(raw("first"));
    expect(
      await Effect.runPromise(
        readHarrysPage(harrysPageUrl(104), (e) => e, 0, opts),
      ),
    ).toBe(raw("first"));

    const rotatedProxy =
      "http://evomi_user:evomiSecret99_country-US_session-rot00001@core-residential.evomi.com:1000/";
    expect(seen).toEqual([
      { url: harrysPageUrl(0), proxy: initialProxy, cookie: null },
      { url: harrysPageUrl(0), proxy: initialProxy, cookie: challenge1 },
      { url: harrysPageUrl(103), proxy: initialProxy, cookie: challenge1 },
      { url: harrysPageUrl(103), proxy: rotatedProxy, cookie: null },
      { url: harrysPageUrl(103), proxy: rotatedProxy, cookie: challenge2 },
      { url: harrysPageUrl(104), proxy: rotatedProxy, cookie: challenge2 },
    ]);
  } finally {
    mock.mockRestore();
  }
});

test("Harry's bounds Evomi HTTP 403 rotations per page and per chunk and stops cleanly", async () => {
  const seenProxies: (string | undefined)[] = [];
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(async (_input, init) => {
      seenProxies.push(proxyOf(init));
      return new Response("Access Denied", {
        status: 403,
        headers: {
          "content-type": "text/html",
          server: "cloudflare",
          "x-sucuri-block": "GEO02",
        },
      });
    }),
  );

  try {
    let seq = 0;
    const initialProxy =
      "http://evomi_user:evomiSecret99_country-US_session-base0001@core-residential.evomi.com:1000/";
    const opts = {
      proxy: initialProxy,
      generateSessionId: () => `rot${String(++seq).padStart(5, "0")}`,
    };

    // Initial page tries initial + HARRYS_PROXY_ROTATIONS_PER_PAGE (2) = 3 sessions, then fails fast.
    const ownerExit = await Effect.runPromiseExit(
      readHarrysPage(HARRYS_OWNER, (e) => e, 0, opts),
    );
    expect(Exit.isFailure(ownerExit)).toBe(true);
    if (Exit.isFailure(ownerExit)) {
      const failure = Cause.squash(ownerExit.cause);
      expect(failure).toBeInstanceOf(HarrysProviderError);
      expect(ProviderChunkClock.deferralOf(failure)).toBeNull();
      if (failure instanceof HarrysProviderError) {
        expect(failure.message).toContain("HTTP403");
      }
    }
    expect(seenProxies).toHaveLength(HARRYS_PROXY_ROTATIONS_PER_PAGE + 1);

    // Continued 403s in the same chunk stop rotating once HARRYS_PROXY_ROTATIONS_PER_CHUNK (4) is reached.
    const midExit1 = await Effect.runPromiseExit(
      readHarrysPage(harrysPageUrl(103), (e) => e, 0, opts),
    );
    expect(Exit.isFailure(midExit1)).toBe(true);
    if (Exit.isFailure(midExit1)) {
      expect(Cause.squash(midExit1.cause)).toBeInstanceOf(
        ProviderRefusedDeferred,
      );
    }

    await Effect.runPromiseExit(
      readHarrysPage(harrysPageUrl(104), (e) => e, 0, opts),
    );
    await Effect.runPromiseExit(
      readHarrysPage(harrysPageUrl(105), (e) => e, 0, opts),
    );

    expect(new Set(seenProxies).size).toBe(
      HARRYS_PROXY_ROTATIONS_PER_CHUNK + 1,
    );
    expect(seenProxies).toHaveLength(8);
  } finally {
    mock.mockRestore();
  }
});

test("Harry's does not rotate proxy session on HTTP 403 with Retry-After or on non-Evomi proxies", async () => {
  const seenProxies: (string | undefined)[] = [];
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(async (input, init) => {
      seenProxies.push(proxyOf(init));
      const url = String(input);
      return new Response("Access Denied", {
        status: 403,
        headers: {
          "content-type": "text/html",
          ...(url === harrysPageUrl(103) ? { "retry-after": "60" } : {}),
        },
      });
    }),
  );

  try {
    let seq = 0;
    const evomiExit = await Effect.runPromiseExit(
      readHarrysPage(harrysPageUrl(103), (e) => e, 0, {
        proxy: TEST_EVOMI_PROXY,
        generateSessionId: () => `rot${String(++seq).padStart(5, "0")}`,
      }),
    );
    expect(Exit.isFailure(evomiExit)).toBe(true);
    if (Exit.isFailure(evomiExit)) {
      const failure = Cause.squash(evomiExit.cause);
      expect(failure).toBeInstanceOf(ProviderRefusedDeferred);
      const deferral = ProviderChunkClock.deferralOf(failure);
      expect(deferral).not.toBeNull();
      if (deferral) {
        expect(ProviderChunkClock.cooldownOf(deferral)?.retryAfterMs).toBe(
          60_000,
        );
      }
    }
    expect(seenProxies).toEqual([TEST_EVOMI_PROXY]);
    expect(seq).toBe(0);

    seenProxies.length = 0;
    const otherProxy = "http://user:pass@proxy.other-provider.net:8080";
    const otherExit = await Effect.runPromiseExit(
      readHarrysPage(HARRYS_OWNER, (e) => e, 0, {
        proxy: otherProxy,
        generateSessionId: () => `rot${String(++seq).padStart(5, "0")}`,
      }),
    );
    expect(Exit.isFailure(otherExit)).toBe(true);
    expect(seenProxies).toEqual([otherProxy]);
    expect(seq).toBe(0);
  } finally {
    mock.mockRestore();
  }
});

test("Harry's retries transient proxy tunnel errors and redacts proxy credentials from thrown HarrysProviderError messages", async () => {
  const stickyProxy =
    "http://evomi_user:evomiSecret99_country-US_session-ab12cd34@core-residential.evomi.com:1000/";
  let calls = 0;
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    fetchImplementation(async () => {
      calls++;
      if (calls === 1) {
        throw new Error(`Proxy refused to open a tunnel via ${stickyProxy}`);
      }
      return new Response(raw("first"), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }),
  );

  try {
    const ok = await Effect.runPromise(
      readHarrysPage(harrysPageUrl(0), (e) => e, 0, { proxy: stickyProxy }),
    );
    expect(ok).toBe(raw("first"));
    expect(calls).toBe(2);

    mock.mockRestore();
    calls = 0;
    const failingMock = spyOn(globalThis, "fetch").mockImplementation(
      fetchImplementation(async () => {
        calls++;
        throw new Error(
          `Proxy refused to open a tunnel via ${stickyProxy} (password evomiSecret99_country-US)`,
        );
      }),
    );
    try {
      const exit = await Effect.runPromiseExit(
        readHarrysPage(HARRYS_OWNER, (e) => e, 0, { proxy: stickyProxy }),
      );
      expect(calls).toBe(3);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        expect(failure).toBeInstanceOf(HarrysProviderError);
        if (failure instanceof HarrysProviderError) {
          expect(failure.message).not.toContain("evomi_user");
          expect(failure.message).not.toContain("evomiSecret99");
          expect(failure.message).not.toContain("ab12cd34");
          expect(failure.message).toContain("[REDACTED_PROXY]");
          expect(failure.cause).toBeInstanceOf(Error);
          if (failure.cause instanceof Error) {
            expect(failure.cause.message).not.toContain("evomi_user");
            expect(failure.cause.message).not.toContain("evomiSecret99");
            expect(failure.cause.message).not.toContain("ab12cd34");
          }
        }
      }
    } finally {
      failingMock.mockRestore();
    }
  } finally {
    mock.mockRestore();
  }
});
