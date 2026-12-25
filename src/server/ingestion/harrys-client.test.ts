import { beforeEach, expect, test, spyOn } from "bun:test";
import { Cause, Effect, Exit } from "effect";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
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

beforeEach(() => {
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
            "cf-ray": "a6f6fc967be5f2c0-FRA",
            "x-sucuri-id": "12001",
            "x-sucuri-block": "GEO02",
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
      expect((failure as Error).message).toContain(
        "cf-ray=a6f6fc967be5f2c0-FRA",
      );
      expect((failure as Error).message).toContain("x-sucuri-block=GEO02");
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
