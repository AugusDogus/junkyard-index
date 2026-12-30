import { expect, spyOn, test } from "bun:test";
import { Effect, Either, Fiber, TestClock, TestContext } from "effect";
import {
  ProviderCapacityDeferred,
  ProviderChunkClock,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import type {
  BrowserDocumentPage,
  BrowserSessions,
} from "./document-transport";
import { KernelApiError } from "./kernel-sessions";
import { runWithQueuedHost } from "./provider-host-test-support";
import {
  sharedProviderHostPolicy,
  sharedProviderHostSlot,
  sharedProviderHostTurn,
} from "./shared-provider-host";
import { validationRejectionKind } from "./ingestion-validation";
import { ProviderFailure } from "./provider-failure";
import { IngestionProxy } from "./ingestion-proxy";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { tenantScope } from "./urgiis-cursor";
import { UrgiisTenant } from "./urgiis-tenant";
import { BoatReaderError, type BoatReader } from "./boat-reader";
import { Config, Database } from "./context";
import { YardReaderStopped } from "./kernel-yard-reader";
import {
  isBoatInitialPageFailure,
  readUrgiisPage,
  URGIIS_MAX_BODY_BYTES,
  urgiisChallengeReader,
  urgiisInitialOpeningRead,
  urgiisPageReader,
} from "./urgiis-client";

// A complete native document: the shared document grammar checks every read.
const nativeHtml = "<html><body>native HTML</body></html>";
const tenant: UrgiisTenant = {
  code: "fixture",
  origin: "https://example.com",
  urgid: "PP42",
  pathStyle: "parts",
  makesPath: "/parts/makes/",
  arrivalsPath: "/recent-arrivals/",
  ownerPath: "/",
  ownerClaims: ["Fixture"],
  cookie: "urg_hv=1",
  pacingMs: 1,
  requestTimeoutMs: 40_000,
  minimumInventory: 1,
  photoCodes: ["pp42"],
  skipBlankVin: false,
  placeholderStocks: [],
  attribution: { kind: "site" },
  yard: {
    source: "urgiis",
    code: "fixture",
    name: "Fixture",
    operator: null,
    address: "1 Main St",
    city: "Test",
    state: "MN",
    postalCode: "55044",
    lat: 44,
    lng: -93,
    phone: null,
    email: null,
    websiteUrl: "https://example.com/",
  },
};

test("URG IIS sends the configured verification cookie and owned complete HTML requests", async () => {
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(nativeHtml, {
      headers: { "content-type": "text/html; charset=UTF-8" },
    }),
  );
  try {
    expect(
      await Effect.runPromise(
        readUrgiisPage(tenant.origin + tenant.makesPath, tenant),
      ),
    ).toBe(nativeHtml);
    expect(fetch).toHaveBeenCalledTimes(1);
    const request = fetch.mock.calls[0];
    expect(request?.[0]).toBe("https://example.com/parts/makes/");
    expect(request?.[1]?.redirect).toBe("manual");
    expect(new Headers(request?.[1]?.headers).get("cookie")).toBe("urg_hv=1");
    await expect(
      Effect.runPromise(
        readUrgiisPage("https://other.example/parts/makes/", tenant),
      ),
    ).rejects.toThrow("outside the qualified native graph");
    await expect(
      Effect.runPromise(
        readUrgiisPage(tenant.origin + "/parts/FORD/?page=2", tenant),
      ),
    ).rejects.toThrow("outside the qualified native graph");
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

test("URG IIS encodes model-name parentheses without changing the published graph", async () => {
  const literal = tenant.origin + "/parts/CHRYSLER/NEW_YORKER_(RWD)/";
  const encoded = tenant.origin + "/parts/CHRYSLER/NEW_YORKER_%28RWD%29/";
  const nativeResponse = () => {
    const response = new Response(nativeHtml, {
      headers: { "content-type": "text/html" },
    });
    Object.defineProperty(response, "url", { value: encoded });
    return response;
  };
  const fetch = spyOn(globalThis, "fetch")
    .mockRejectedValue(
      new Error("Unexpected extra request in offline IIS test"),
    )
    .mockResolvedValueOnce(nativeResponse())
    .mockResolvedValueOnce(nativeResponse());
  try {
    expect(await Effect.runPromise(readUrgiisPage(literal, tenant))).toBe(
      nativeHtml,
    );
    expect(await Effect.runPromise(readUrgiisPage(encoded, tenant))).toBe(
      nativeHtml,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map((call) => call[0])).toEqual([encoded, encoded]);
  } finally {
    fetch.mockRestore();
  }
});

test("URG IIS sends the qualified tenant's User-Agent", async () => {
  const firefox: UrgiisTenant = { ...tenant, userAgent: "firefox" };
  const nativeResponse = () =>
    new Response(nativeHtml, { headers: { "content-type": "text/html" } });
  const fetch = spyOn(globalThis, "fetch")
    .mockRejectedValue(
      new Error("Unexpected extra request in offline IIS test"),
    )
    .mockResolvedValueOnce(nativeResponse())
    .mockResolvedValueOnce(nativeResponse());
  try {
    for (const configured of [firefox, tenant])
      await Effect.runPromise(readUrgiisPage(tenant.origin + "/", configured));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      new Headers(fetch.mock.calls[0]?.[1]?.headers).get("user-agent"),
    ).toBe(
      "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0",
    );
    expect(
      new Headers(fetch.mock.calls[1]?.[1]?.headers).get("user-agent"),
    ).toContain("Chrome/142.0.0.0");
  } finally {
    fetch.mockRestore();
  }
});

for (const status of [403, 429] as const) {
  test(`URG IIS stops immediately on HTTP${status} and retains Retry-After`, async () => {
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("blocked", {
        status,
        headers: { "content-type": "text/html", "Retry-After": "3600" },
      }),
    );
    try {
      const result = await Effect.runPromise(
        readUrgiisPage(tenant.origin + tenant.makesPath, tenant).pipe(
          Effect.either,
        ),
      );
      expect(result._tag).toBe("Left");
      if (result._tag !== "Left") throw new Error("Expected blocked response");
      if (ProviderChunkClock.isDeferral(result.left)) throw result.left;
      expect(result.left.kind).toBe("blocked");
      if (result.left.kind !== "blocked")
        throw new Error("Expected structured host block");
      expect(result.left.status).toBe(status);
      expect(result.left.retryAfterMs).toBe(3_600_000);
      expect(result.left.message).toContain("Retry-After: 3600");
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
    }
  });
}

test("a URG IIS block records who refused it and only stops its tenant", async () => {
  const page = "<title>Just a moment...</title>\n" + "x".repeat(2_000);
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(page, {
      status: 403,
      headers: {
        "content-type": "text/html",
        server: "cloudflare",
        "cf-ray": "8f00000000000000-ORD",
        "cf-mitigated": "challenge",
      },
    }),
  );
  try {
    const result = await Effect.runPromise(
      readUrgiisPage(tenant.origin + tenant.makesPath, tenant).pipe(
        Effect.either,
      ),
    );
    if (result._tag !== "Left") throw new Error("Expected blocked response");
    if (ProviderChunkClock.isDeferral(result.left)) throw result.left;
    expect(result.left.kind).toBe("blocked");
    const message = result.left.message;
    expect(message).toContain("server=cloudflare");
    expect(message).toContain("cf-ray=8f00000000000000-ORD");
    expect(message).toContain("cf-mitigated=challenge");
    expect(message).toContain("<title>Just a moment...</title> xxx");
    expect(message).not.toContain("x".repeat(600));
    expect(message).toContain("without one only this tenant stops");
    expect(message).not.toContain("the source stops");
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

test("a URG IIS read whose retry cannot get a shared host turn in this chunk ends with its failure", async () => {
  // Under 07:00 contention a failing page's retries cannot all get turns in
  // one chunk. Ending the read with its failure lets the connector defer the
  // model and carry its donors instead of deferring onto the same page.
  const site: UrgiisTenant = { ...tenant, origin: "https://eagleautopart.com" };
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => new Response("", { status: 500 }), {
      preconnect: globalThis.fetch.preconnect,
    }),
  );
  try {
    const run = await runWithQueuedHost(
      ProviderChunkClock.deadline({
        duration: "8 minutes",
        onTimeout: () => new Error("work deadline"),
      })(readUrgiisPage(site.origin + site.makesPath, site)),
      { turnWaitMs: 150_000 },
    );
    if (Either.isRight(run.result)) throw new Error("Expected a failure");
    expect(run.result.left).not.toBeInstanceOf(ProviderTurnDeferred);
    expect(run.result.left).toMatchObject({
      tag: "UrgiisError",
      kind: "failure",
    });
    expect(run.turns).toHaveLength(2);
    expect(run.cancelled).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
}, 60_000);

test("a URG IIS read keeps the shared URG gap inside its turn's lease", async () => {
  // The turn wraps the raw fetch, so it must hold the 3.5 s gap itself before
  // another URG source may reach the shared backend.
  const site: UrgiisTenant = { ...tenant, origin: "https://eagleautopart.com" };
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        new Response(nativeHtml, {
          headers: { "content-type": "text/html; charset=UTF-8" },
        }),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    for (const read of [
      readUrgiisPage(site.origin + site.makesPath, site),
      ProviderChunkClock.deadline({
        duration: "3 minutes",
        onTimeout: () => new Error("work deadline"),
      })(readUrgiisPage(site.origin + site.makesPath, site)),
    ]) {
      const run = await runWithQueuedHost(read, { turnWaitMs: 10_000 });
      expect(run.result).toEqual(Either.right(nativeHtml));
      expect(run.turns).toHaveLength(1);
      const turn = run.turns[0];
      expect(
        (turn?.releasedAt ?? 0) - (turn?.acquiredAt ?? 0),
      ).toBeGreaterThanOrEqual(
        sharedProviderHostPolicy(site.origin)?.gapMs ?? NaN,
      );
    }
  } finally {
    fetch.mockRestore();
  }
}, 60_000);

test("URG IIS reads that share a turn keep the URG gap after a slotted request and after each other", async () => {
  // A URG IIS read makes a raw fetch. Inside an enclosing turn it must still
  // wait out the gap after the turn's previous request and record its own end.
  const site: UrgiisTenant = {
    ...tenant,
    origin: "https://eagleautopart.com",
    pacingMs: 0,
  };
  const gapMs = sharedProviderHostPolicy(site.origin)?.gapMs ?? NaN;
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        new Response(nativeHtml, {
          headers: { "content-type": "text/html; charset=UTF-8" },
        }),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    const owner = site.origin + site.ownerPath;
    const run = await runWithQueuedHost(
      Effect.all([
        Effect.promise(() => globalThis.fetch(owner)).pipe(
          sharedProviderHostSlot(owner),
        ),
        readUrgiisPage(site.origin + site.makesPath, site),
        readUrgiisPage(site.origin + site.makesPath, site),
      ]).pipe(sharedProviderHostTurn(site.origin, 3)),
      { turnWaitMs: 0, requestMs: () => 2_000 },
    );
    if (Either.isLeft(run.result)) throw run.result.left;
    expect(run.turns).toHaveLength(1);
    expect(run.requests).toHaveLength(3);
    const [slotted, first, second] = run.requests;
    if (!slotted || !first || !second) throw new Error("Expected requests");
    expect(first.startedAt - slotted.endedAt).toBeGreaterThanOrEqual(gapMs);
    expect(second.startedAt - first.endedAt).toBeGreaterThanOrEqual(gapMs);
    expect(
      (run.turns[0]?.releasedAt ?? 0) - second.endedAt,
    ).toBeGreaterThanOrEqual(gapMs);
  } finally {
    fetch.mockRestore();
  }
}, 60_000);

// Norb's on November 26, 2026: Cloudflare kept serving `/parts/ACURA` from a
// render the origin cut off after 10.7 seconds (67,462 bytes, no closing
// tags) for hours. A query string misses that cache rule when the request
// carries the `urg_hv` cookie, and the plugin does not reflect it.
const truncatedMake =
  '<!DOCTYPE html><html><head></head><body><div id="x-main"><div class="entry-content">\n<!-- plugin=object-cache-pro metric#ms-total=10672.79 -->';
const completeMake =
  '<!DOCTYPE html><html><head></head><body><div id="iiscont"></div></body></html>';
const cached = (body: string, status: string) =>
  new Response(body, {
    headers: { "content-type": "text/html", "cf-cache-status": status },
  });

test("a URG IIS page Cloudflare serves truncated from its cache is reread past the cache", async () => {
  const make = tenant.origin + "/parts/ACURA";
  const fetch = spyOn(globalThis, "fetch")
    .mockRejectedValue(
      new Error("Unexpected extra request in offline IIS test"),
    )
    .mockResolvedValueOnce(cached(truncatedMake, "HIT"))
    .mockResolvedValueOnce(cached(completeMake, "BYPASS"));
  try {
    expect(await Effect.runPromise(readUrgiisPage(make, tenant))).toBe(
      completeMake,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]?.[0]).toBe(make);
    const busted = String(fetch.mock.calls[1]?.[0]);
    expect(busted).toMatch(
      /^https:\/\/example\.com\/parts\/ACURA\?cb=[0-9a-f]{16}$/,
    );
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("cookie")).toBe(
      "urg_hv=1",
    );
  } finally {
    fetch.mockRestore();
  }
});

// Eagle on December 9 and 10, 2026: Cloudflare stored an empty 200 for the
// owner page with no content type (content-length 0, age 1820), so every
// chunk read the same blank copy and the tenant was blocked for two runs.
// The same URL with a cache-busting query string returned the full page.
const blankCopy = (status: string) =>
  new Response(new Uint8Array(0), {
    headers: {
      "content-length": "0",
      "cf-cache-status": status,
      "cache-control": "max-age=2592000",
      age: "1820",
      server: "cloudflare",
    },
  });

test("a blank untyped URG IIS page from Cloudflare's cache is reread past the cache", async () => {
  const owner = tenant.origin + "/";
  const fetch = spyOn(globalThis, "fetch")
    .mockRejectedValue(
      new Error("Unexpected extra request in offline IIS test"),
    )
    .mockResolvedValueOnce(blankCopy("HIT"))
    .mockResolvedValueOnce(cached(completeMake, "BYPASS"));
  try {
    expect(await Effect.runPromise(readUrgiisPage(owner, tenant))).toBe(
      completeMake,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1]?.[0])).toMatch(
      /^https:\/\/example\.com\/\?cb=[0-9a-f]{16}$/,
    );
  } finally {
    fetch.mockRestore();
  }
});

test("a blank untyped URG IIS page from the origin fails naming its content type and cache status", async () => {
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => blankCopy("DYNAMIC"), {
      preconnect: globalThis.fetch.preconnect,
    }),
  );
  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          readUrgiisPage(tenant.origin + "/", tenant).pipe(Effect.either),
        );
        yield* TestClock.adjust("1 minute");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    if (result._tag !== "Left") throw new Error("Expected a failed read");
    if (ProviderChunkClock.isDeferral(result.left)) throw result.left;
    expect(result.left.kind).toBe("failure");
    expect(result.left.message).toContain(
      "received HTTP200 with content-type absent (cf-cache-status DYNAMIC)",
    );
    // Retried at the origin, never past a cache.
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [url] of fetch.mock.calls)
      expect(String(url)).toBe(tenant.origin + "/");
  } finally {
    fetch.mockRestore();
  }
});

test("a URG IIS cache-busted reread that is still served from the cache fails closed", async () => {
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => cached(truncatedMake, "HIT"), {
      preconnect: globalThis.fetch.preconnect,
    }),
  );
  try {
    // Its retries back off 4 and 8 seconds on the test clock.
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          readUrgiisPage(tenant.origin + "/parts/ACURA", tenant).pipe(
            Effect.either,
          ),
        );
        yield* TestClock.adjust("1 minute");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    if (result._tag !== "Left") throw new Error("Expected a cached reread");
    if (ProviderChunkClock.isDeferral(result.left)) throw result.left;
    expect(result.left.message).toContain("cf-cache-status HIT");
    expect(result.left.message).toContain("cache-busting");
    expect(result.left.message).toContain("Prior inventory is preserved");
    expect(result.left.kind).toBe("cached");
    // Not retried: one cached page and its cached reread, two host turns.
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
});

test("a complete URG IIS page from Cloudflare's cache is not reread", async () => {
  const fetch = spyOn(globalThis, "fetch")
    .mockRejectedValue(
      new Error("Unexpected extra request in offline IIS test"),
    )
    .mockResolvedValueOnce(cached(completeMake, "HIT"));
  try {
    expect(
      await Effect.runPromise(
        readUrgiisPage(tenant.origin + "/parts/ACURA", tenant),
      ),
    ).toBe(completeMake);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

// The shared document grammar fails an incomplete page in the reader, so it
// is handled as a failed read instead of reaching the parser. An origin
// render may finish on a retry; a cached copy that cannot be reread past the
// cache (no verification cookie) is the same copy every time, so it is not
// retried in the client.
test.each([
  ["uncached", tenant, "MISS", "failure", 3],
  [
    "without a verification cookie",
    { ...tenant, cookie: null },
    "HIT",
    "cached",
    1,
  ],
] as const)(
  "a truncated URG IIS page %s is not reread past the cache and fails as a read",
  async (_case, site, status, kind, requests) => {
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(async () => cached(truncatedMake, status), {
        preconnect: globalThis.fetch.preconnect,
      }),
    );
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            readUrgiisPage(site.origin + "/parts/ACURA", site).pipe(
              Effect.either,
            ),
          );
          yield* TestClock.adjust("1 minute");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      if (result._tag !== "Left") throw new Error("Expected a failed read");
      if (ProviderChunkClock.isDeferral(result.left)) throw result.left;
      expect(result.left.kind).toBe(kind);
      expect(result.left.message).toContain("ended before </html>");
      expect(result.left.cause?.kind).toBe("truncated");
      expect(validationRejectionKind(result.left)).toBeNull();
      // Never a cache-busted URL.
      expect(fetch).toHaveBeenCalledTimes(requests);
      for (const [url] of fetch.mock.calls)
        expect(String(url)).toBe(site.origin + "/parts/ACURA");
    } finally {
      fetch.mockRestore();
    }
  },
);

test("an oversize URG IIS page ends the read with its typed fault and no retries", async () => {
  // The body is over the cap every time, so a retry only spends host turns.
  const oversize = "x".repeat(URGIIS_MAX_BODY_BYTES + 1);
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => cached(oversize, "MISS"), {
      preconnect: globalThis.fetch.preconnect,
    }),
  );
  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          readUrgiisPage(tenant.origin + "/parts/ACURA", tenant).pipe(
            Effect.either,
          ),
        );
        yield* TestClock.adjust("1 minute");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    if (result._tag !== "Left") throw new Error("Expected an oversize read");
    if (ProviderChunkClock.isDeferral(result.left)) throw result.left;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.left.cause).toBeInstanceOf(ProviderFailure);
    expect(result.left.cause?.fault).toEqual({
      kind: "oversize",
      limitBytes: URGIIS_MAX_BODY_BYTES,
    });
    expect(result.left.message).toContain("exceeds 4 MiB");
    // The shared reader's mark for an enforced oversize body survives.
    expect(validationRejectionKind(result.left)).toBe("transient");
  } finally {
    fetch.mockRestore();
  }
});

test("a URG IIS page Cloudflare serves cut off inside a script is reread, not a defect", async () => {
  const fetch = spyOn(globalThis, "fetch")
    .mockRejectedValue(
      new Error("Unexpected extra request in offline IIS test"),
    )
    .mockResolvedValueOnce(cached('<html><head><script>var urgid = "x', "HIT"))
    .mockResolvedValueOnce(cached(completeMake, "BYPASS"));
  try {
    const exit = await Effect.runPromiseExit(
      readUrgiisPage(tenant.origin + "/parts/ACURA", tenant),
    );
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") expect(exit.value).toBe(completeMake);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
});

/** A browser session page serving `html`: the first read on an origin
 * navigates, later reads there are in-page fetches. */
function servingBrowser(html: string, create?: () => Promise<never>) {
  const reads: string[] = [];
  const events: string[] = [];
  let current = "about:blank";
  const headers: [string, string][] = [
    ["content-type", "text/html; charset=UTF-8"],
  ];
  const page: BrowserDocumentPage = {
    url: () => current,
    goto: async (url) => {
      reads.push("navigate " + url);
      current = url;
      const request = {
        redirectedFrom: () => null,
        response: async () => response,
      };
      const response = {
        status: () => 200,
        url: () => url,
        headersArray: async () =>
          headers.map(([name, value]) => ({ name, value })),
        body: async () => Buffer.from(html),
        request: () => request,
      };
      return response;
    },
    evaluate: async (_run, request) => {
      reads.push("fetch " + request.url);
      return {
        status: 200,
        url: request.url,
        redirected: false,
        headers,
        body: Buffer.from(html).toString("base64"),
      };
    },
    cancel: async () => undefined,
  };
  const sessions: BrowserSessions = {
    provider: "kernel",
    lease: Effect.acquireRelease(
      Effect.sync(() => {
        events.push("lease");
      }),
      () =>
        Effect.sync(() => {
          events.push("release");
        }),
    ),
    create: async () => {
      events.push("create");
      if (create) return create();
      return { id: "s", wsEndpoint: "wss://browser/s" };
    },
    stop: async () => {
      events.push("stop");
    },
    connect: async () => ({ page, close: async () => undefined }),
  };
  return { sessions, reads, events };
}

const browserTenant: UrgiisTenant = {
  ...tenant,
  code: "browser-fixture",
  origin: "https://browser.example.com",
  transport: "browser",
  yard: {
    ...tenant.yard,
    code: "browser-fixture",
    websiteUrl: "https://browser.example.com/",
  },
};

test("a browser-transport tenant reads through its chunk's browser while other tenants stay native", async () => {
  // From December 8, 2026 Cloudflare answered every native request to Ace
  // from Vercel with HTTP 403 and cf-mitigated=challenge, whatever the
  // headers; a Kernel browser with a Windows Chrome user agent got the page.
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(nativeHtml, { headers: { "content-type": "text/html" } }),
  );
  const browser = servingBrowser(nativeHtml);
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const readPage = yield* urgiisPageReader(browser.sessions);
          expect(
            yield* readPage(
              browserTenant.origin + browserTenant.makesPath,
              browserTenant,
            ),
          ).toBe(nativeHtml);
          expect(
            yield* readPage(
              browserTenant.origin + browserTenant.ownerPath,
              browserTenant,
            ),
          ).toBe(nativeHtml);
          expect(
            yield* readPage(tenant.origin + tenant.makesPath, tenant),
          ).toBe(nativeHtml);
          // One browser for the chunk, open until its scope closes.
          expect(browser.events).toEqual(["lease", "create"]);
        }),
      ),
    );
    expect(fetch.mock.calls.map((call) => String(call[0]))).toEqual([
      tenant.origin + tenant.makesPath,
    ]);
    expect(browser.reads).toEqual([
      "navigate https://browser.example.com/cdn-cgi/trace",
      "fetch https://browser.example.com/parts/makes/",
      "fetch https://browser.example.com/",
    ]);
    expect(browser.events).toEqual(["lease", "create", "stop", "release"]);
  } finally {
    fetch.mockRestore();
  }
});

test("a chunk that reads only native tenants opens no browser", async () => {
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(nativeHtml, { headers: { "content-type": "text/html" } }),
  );
  const browser = servingBrowser(nativeHtml);
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(urgiisPageReader(browser.sessions), (readPage) =>
          readPage(tenant.origin + tenant.makesPath, tenant),
        ),
      ),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(browser.events).toEqual([]);
  } finally {
    fetch.mockRestore();
  }
});

test("a browser tenant's refused Kernel create defers its read without a retry", async () => {
  const browser = servingBrowser(nativeHtml, async () => {
    throw new KernelApiError({
      operation: "create",
      status: 429,
      code: "org_limit_exceeded",
      detail: "Too many browsers.",
    });
  });
  const error = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(urgiisPageReader(browser.sessions), (readPage) =>
        readPage(browserTenant.origin + browserTenant.makesPath, browserTenant),
      ),
    ).pipe(Effect.flip),
  );
  expect(error).toBeInstanceOf(ProviderCapacityDeferred);
  expect(browser.events.filter((e) => e === "create")).toHaveLength(1);
  expect(browser.reads).toEqual([]);
});

test("tilghmans uses proxy transport without changing qualification or cursor scope and routes through sticky INGESTION_PROXY_URL", async () => {
  const tilghmans = URGIIS_TENANTS.find((t) => t.code === "tilghmans");
  if (!tilghmans) throw new Error("Missing URG tenant tilghmans");
  expect(tilghmans.transport).toBe("proxy");

  const directTilghmans: UrgiisTenant = { ...tilghmans, transport: undefined };
  expect(UrgiisTenant.qualification(tilghmans)).toEqual(
    UrgiisTenant.qualification(directTilghmans),
  );
  expect(tenantScope(URGIIS_TENANTS)).toBe(
    tenantScope(
      URGIIS_TENANTS.map((t) => (t.code === "tilghmans" ? directTilghmans : t)),
    ),
  );

  const proxyBase =
    "http://user_proxy:secretPass99@core-residential.evomi.com:1000";
  const stickyProxy = IngestionProxy.stickyFromEnv(
    { INGESTION_PROXY_URL: proxyBase },
    "ab12cd34",
  );
  expect(stickyProxy).toBe(
    "http://user_proxy:secretPass99_session-ab12cd34@core-residential.evomi.com:1000/",
  );

  const browser = servingBrowser(nativeHtml);
  const calls: { url: string; proxy: string | undefined }[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const proxy =
          init && "proxy" in init && typeof init.proxy === "string"
            ? init.proxy
            : undefined;
        calls.push({ url: String(input), proxy });
        return new Response(nativeHtml, {
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    const tilghmansFast = { ...tilghmans, pacingMs: 0 };
    const html = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const readPage = yield* urgiisPageReader(
            browser.sessions,
            undefined,
            stickyProxy,
          );
          return yield* readPage(
            tilghmansFast.origin + tilghmansFast.makesPath,
            tilghmansFast,
          );
        }),
      ),
    );
    expect(html).toBe(nativeHtml);
    expect(calls).toEqual([
      {
        url: "https://tilghmansautoparts.com/used-parts/makes/",
        proxy: stickyProxy,
      },
    ]);
    expect(browser.events).toEqual([]);
  } finally {
    fetch.mockRestore();
  }
});

test("fitz uses proxy transport without changing qualification or cursor scope and routes through sticky INGESTION_PROXY_URL", async () => {
  const fitz = URGIIS_TENANTS.find((t) => t.code === "fitz");
  if (!fitz) throw new Error("Missing URG tenant fitz");
  expect(fitz.transport).toBe("proxy");

  const directFitz: UrgiisTenant = { ...fitz, transport: undefined };
  expect(UrgiisTenant.qualification(fitz)).toEqual(
    UrgiisTenant.qualification(directFitz),
  );
  expect(tenantScope(URGIIS_TENANTS)).toBe(
    tenantScope(
      URGIIS_TENANTS.map((t) => (t.code === "fitz" ? directFitz : t)),
    ),
  );

  const proxyBase =
    "http://user_proxy:secretPass99@core-residential.evomi.com:1000";
  const stickyProxy = IngestionProxy.stickyFromEnv(
    { INGESTION_PROXY_URL: proxyBase },
    "cd34ef56",
  );
  expect(stickyProxy).toBe(
    "http://user_proxy:secretPass99_session-cd34ef56@core-residential.evomi.com:1000/",
  );

  const browser = servingBrowser(nativeHtml);
  const calls: {
    url: string;
    proxy: string | undefined;
    cookie: string | null;
  }[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const proxy =
          init && "proxy" in init && typeof init.proxy === "string"
            ? init.proxy
            : undefined;
        calls.push({
          url: String(input),
          proxy,
          cookie: new Headers(init?.headers).get("cookie"),
        });
        return new Response(nativeHtml, {
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    const fitzFast = { ...fitz, pacingMs: 0 };
    const html = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const readPage = yield* urgiisPageReader(
            browser.sessions,
            undefined,
            stickyProxy,
          );
          return yield* readPage(
            fitzFast.origin + fitzFast.ownerPath,
            fitzFast,
          );
        }),
      ),
    );
    expect(html).toBe(nativeHtml);
    expect(calls).toEqual([
      {
        url: "https://www.fitzautoparts.com/",
        proxy: stickyProxy,
        cookie: "urg_hv=1",
      },
    ]);
    expect(browser.events).toEqual([]);
  } finally {
    fetch.mockRestore();
  }
});

const boatTenant: UrgiisTenant = {
  ...tenant,
  code: "boat-fixture",
  origin: "https://boat.example.com",
  transport: "boat",
  pacingMs: 0,
  requestTimeoutMs: 120_000,
  yard: {
    ...tenant.yard,
    code: "boat-fixture",
    websiteUrl: "https://boat.example.com/",
  },
};

test("a yard its reader stopped for the day is blocked in one read, on any page", async () => {
  for (const path of [boatTenant.ownerPath, "/parts/ACURA"]) {
    let calls = 0;
    const reader: BoatReader = {
      ready: async () => {},
      read: async () => {
        calls += 1;
        throw new YardReaderStopped("boat.example.com", "the cap is spent");
      },
    };
    const result = await Effect.runPromise(
      readUrgiisPage(boatTenant.origin + path, boatTenant, {
        kind: "boat",
        reader,
      }).pipe(Effect.either),
    );
    expect(result).toMatchObject({
      _tag: "Left",
      left: { kind: "blocked", status: 403, retryAfterMs: 0 },
    });
    expect(calls).toBe(1);
  }
});

test("a yard waits, unblocked and without retries, when its reader has no room for a browser", async () => {
  let calls = 0;
  const deferral = new ProviderCapacityDeferred({
    provider: "Kernel",
    detail: "HTTP 429",
  });
  const result = await Effect.runPromise(
    readUrgiisPage(boatTenant.origin + boatTenant.ownerPath, boatTenant, {
      kind: "boat",
      reader: {
        ready: async () => {},
        read: async () => {
          calls += 1;
          throw deferral;
        },
      },
    }).pipe(Effect.either),
  );
  expect(result).toEqual(Either.left(deferral));
  expect(calls).toBe(1);
});

test("only the chosen challenge reader is built, and none without its settings", async () => {
  const boat = {
    apiKey: "boat-key",
    sandboxId: "bx_test",
    token: "token",
    proxyUrl: "http://proxy.test:1",
  };
  const build = (
    choice: "kernel" | "boat" | undefined,
    config: { kernelApiKey?: string; boatReader?: typeof boat },
  ) =>
    Effect.runPromise(
      Effect.scoped(urgiisChallengeReader(choice)).pipe(
        Effect.provideService(Config, {
          betterStackHeartbeatUrl: undefined,
          hyperbrowserApiKey: "",
          kernelApiKey: config.kernelApiKey,
          boatReader: config.boatReader ?? null,
        }),
        Effect.provideService(Database, null),
      ),
    );
  // Kernel is the default, and never falls back to a configured Boat machine.
  expect(await build(undefined, { boatReader: boat })).toBeNull();
  expect(await build("kernel", { kernelApiKey: "key" })).toHaveProperty(
    "settle",
  );
  expect(await build("boat", { kernelApiKey: "key" })).toBeNull();
  expect(
    await build("boat", { kernelApiKey: "key", boatReader: boat }),
  ).not.toHaveProperty("settle");
});

test("Boat tenant distinguishes opening-page 403 blocked, /read timeout (boat-timeout), and generic 502 browser crash (boat-browser) in 1 request", async () => {
  const cases = [
    {
      name: "HTTP 403 challenge",
      expectedKind: "blocked" as const,
      expectedBreakerEligible: true,
      read: async () =>
        new Response("<title>Just a moment...</title>", {
          status: 403,
          headers: {
            "content-type": "text/html",
            "cf-mitigated": "challenge",
          },
        }),
    },
    {
      name: "Boat /read HTTP 502 timeout",
      expectedKind: "boat-timeout" as const,
      expectedBreakerEligible: true,
      read: async () => {
        throw new BoatReaderError(
          "read",
          "the service answered HTTP 502",
          502,
          "timeout",
        );
      },
    },
    {
      name: "Boat /read HTTP 502 browser crash",
      expectedKind: "boat-browser" as const,
      expectedBreakerEligible: false,
      read: async () => {
        throw new BoatReaderError(
          "read",
          "the service answered HTTP 502",
          502,
          "browser",
        );
      },
    },
    {
      name: "Boat /read HTTP 504",
      expectedKind: "boat-timeout" as const,
      expectedBreakerEligible: true,
      read: async () => {
        throw new BoatReaderError(
          "read",
          "the service answered HTTP 504",
          504,
          "timeout",
        );
      },
    },
    {
      name: "request TimeoutError",
      expectedKind: "boat-timeout" as const,
      expectedBreakerEligible: true,
      read: async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    },
  ];

  for (const scenario of cases) {
    let calls = 0;
    const reader: BoatReader = {
      ready: async () => {},
      read: async () => {
        calls += 1;
        return scenario.read();
      },
    };
    const result = await Effect.runPromise(
      readUrgiisPage(boatTenant.origin + boatTenant.ownerPath, boatTenant, {
        kind: "boat",
        reader,
      }).pipe(Effect.either),
    );
    expect(result._tag).toBe("Left");
    if (result._tag !== "Left" || ProviderChunkClock.isDeferral(result.left)) {
      throw new Error(`Expected UrgiisError for ${scenario.name}`);
    }
    expect(result.left.kind).toBe(scenario.expectedKind);
    expect(isBoatInitialPageFailure(result.left)).toBe(
      scenario.expectedBreakerEligible,
    );
    expect(calls).toBe(1);
  }
});

test("Boat service.ready() wake errors always return plain retryable failure and never boat-timeout or breaker-eligible", async () => {
  const wakeErrors = [
    new BoatReaderError("GET /", "Boat answered HTTP 502: bad gateway", 502),
    new BoatReaderError(
      "POST /resume",
      "Boat answered HTTP 504: gateway timeout",
      504,
    ),
    new DOMException("The operation timed out.", "TimeoutError"),
  ];
  for (const wakeError of wakeErrors) {
    const reader: BoatReader = {
      ready: async () => {
        throw wakeError;
      },
      read: async () => {
        throw new Error("read must not run when ready fails");
      },
    };
    const result = await Effect.runPromise(
      readUrgiisPage(boatTenant.origin + boatTenant.ownerPath, boatTenant, {
        kind: "boat",
        reader,
      }).pipe(Effect.either),
    );
    expect(result._tag).toBe("Left");
    if (result._tag !== "Left" || ProviderChunkClock.isDeferral(result.left)) {
      throw new Error("Expected UrgiisError");
    }
    expect(result.left.kind).toBe("failure");
    expect(isBoatInitialPageFailure(result.left)).toBe(false);
  }
});

test("Boat closing owner read retries normally and never classifies as boat-timeout or boat-browser", async () => {
  let calls = 0;
  const reader: BoatReader = {
    ready: async () => {},
    read: async () => {
      calls += 1;
      throw new BoatReaderError(
        "read",
        "the service answered HTTP 502",
        502,
        "browser",
      );
    },
  };
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        readUrgiisPage(boatTenant.origin + boatTenant.ownerPath, boatTenant, {
          kind: "boat",
          reader,
        }).pipe(Effect.locally(urgiisInitialOpeningRead, false), Effect.either),
      );
      yield* TestClock.adjust("1 minute");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result._tag).toBe("Left");
  if (result._tag !== "Left" || ProviderChunkClock.isDeferral(result.left)) {
    throw new Error("Expected UrgiisError");
  }
  expect(result.left.kind).toBe("failure");
  expect(isBoatInitialPageFailure(result.left)).toBe(false);
  expect(calls).toBe(3);
});

test("Boat tenant still retries transient 502 on non-initial pages, and non-Boat tenants still retry initial-page 502", async () => {
  let boatCalls = 0;
  const boatReaderStub: BoatReader = {
    ready: async () => {},
    read: async () => {
      boatCalls += 1;
      throw new BoatReaderError("read", "the service answered HTTP 502", 502);
    },
  };
  const boatModelResult = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        readUrgiisPage(boatTenant.origin + "/parts/ACURA", boatTenant, {
          kind: "boat",
          reader: boatReaderStub,
        }).pipe(Effect.either),
      );
      yield* TestClock.adjust("1 minute");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(boatModelResult._tag).toBe("Left");
  if (
    boatModelResult._tag !== "Left" ||
    ProviderChunkClock.isDeferral(boatModelResult.left)
  ) {
    throw new Error("Expected failed read");
  }
  expect(boatModelResult.left.kind).toBe("failure");
  expect(boatCalls).toBe(3);

  let nativeCalls = 0;
  const nativeResult = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        readUrgiisPage(tenant.origin + tenant.ownerPath, tenant, {
          kind: "native",
          document: async () => {
            nativeCalls += 1;
            return new Response("bad gateway", { status: 502 });
          },
        }).pipe(Effect.either),
      );
      yield* TestClock.adjust("1 minute");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(nativeResult._tag).toBe("Left");
  if (
    nativeResult._tag !== "Left" ||
    ProviderChunkClock.isDeferral(nativeResult.left)
  ) {
    throw new Error("Expected failed read");
  }
  expect(nativeResult.left.kind).toBe("failure");
  expect(nativeCalls).toBe(3);
});
