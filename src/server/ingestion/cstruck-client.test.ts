import { describe, expect, spyOn, test } from "bun:test";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { fetchHtpPage } from "./heavytruckparts-connector";
import {
  createHeavyTruckPartsProxySession,
  HTP_PROXY_MAX_RETRIES_PER_REQUEST,
} from "./heavytruckparts-client";
import { HTP_SUPPLIERS, htpStoreUrl } from "./heavytruckparts-yard-metadata";
import { fetchCstruckPage } from "./cstruck-client";
import { parseCstruckStore } from "./cstruck-parser";
import { fetchDutchersPage } from "./dutchers-client";
import { parseDutchersStore } from "./dutchers-scope";
import { CSTRUCK_STORE, CSTRUCK_STORE_REF } from "./cstruck-yard-metadata";
import { htpListingUrl, htpSliceUrl } from "./heavytruckparts-yard-metadata";
import { DUTCHERS_SCOPE, DUTCHERS_STORE } from "./dutchers-yard-metadata";
import { cstruckFixture } from "./cstruck-test-fixtures";

const slice = { start: 1970, end: 1998, make: null };
const pass = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
test("HTTP allowlist rejects foreign suppliers, inquiries, SortBy and unsupported controls before fetching", async () => {
  const fetcher = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected network"),
  );
  try {
    for (const url of [
      CSTRUCK_STORE.replace("7131988", "3987345"),
      htpSliceUrl(CSTRUCK_STORE_REF, slice, 1) + "&page=1",
      "https://www.heavytruckparts.net/partinquiry.php?partid=5528&productcode=7131988&store=1",
      htpSliceUrl(CSTRUCK_STORE_REF, slice, 2).replace("1970", "0970"),
      htpSliceUrl(CSTRUCK_STORE_REF, slice, 2).replace("1998", "1969"),
      htpListingUrl(CSTRUCK_STORE_REF, 2).replace("page=2", "page=81"),
      htpListingUrl(CSTRUCK_STORE_REF, 2) + "&SortBy=year",
      htpListingUrl(CSTRUCK_STORE_REF, 2).replace(
        "&page=2",
        "&SortBy=year&page=2",
      ),
      htpSliceUrl(CSTRUCK_STORE_REF, slice, 1).replace(
        "/Any/Any/",
        "/Mack/Model/",
      ),
    ])
      await expect(Effect.runPromise(fetchCstruckPage(url))).rejects.toThrow(
        "outside",
      );
    expect(fetcher).toHaveBeenCalledTimes(0);
  } finally {
    fetcher.mockRestore();
  }
});

test.each([200, 403, 429])(
  "all three HTP sources share one serial gate and four completed seconds after HTTP %i",
  async (status) => {
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () =>
          new Response(cstruckFixture("store-opening"), {
            status,
            headers: { "Content-Type": "text/html" },
          }),
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const first = yield* Effect.fork(
            Effect.either(fetchCstruckPage(CSTRUCK_STORE)),
          );
          const second = yield* Effect.fork(
            Effect.either(fetchDutchersPage(DUTCHERS_STORE, pass)),
          );
          const third = yield* Effect.fork(
            Effect.either(fetchHtpPage(htpStoreUrl(HTP_SUPPLIERS[0]))),
          );
          yield* TestClock.adjust("3999 millis");
          expect(fetcher).toHaveBeenCalledTimes(1);
          yield* TestClock.adjust("1 millis");
          expect(fetcher).toHaveBeenCalledTimes(2);
          yield* TestClock.adjust("4 seconds");
          expect(fetcher).toHaveBeenCalledTimes(3);
          yield* TestClock.adjust("4 seconds");
          const results = [
            yield* Fiber.join(first),
            yield* Fiber.join(second),
            yield* Fiber.join(third),
          ];
          expect(
            results.every(
              (result) => result._tag === (status === 200 ? "Right" : "Left"),
            ),
          ).toBe(true);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
    } finally {
      fetcher.mockRestore();
    }
  },
);

test.each([
  [200, { "Content-Type": "application/json" }],
  [206, { "Content-Type": "text/html" }],
  [302, { "Content-Type": "text/html", Location: "https://example.com" }],
  [200, { "Content-Type": "text/html", "Content-Range": "bytes 0-5/10" }],
] as const)(
  "invalid HTTP envelope %i stops without retries",
  async (status, headers) => {
    const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("invalid", { status, headers }),
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.either(fetchCstruckPage(CSTRUCK_STORE)),
          );
          yield* TestClock.adjust("4 seconds");
          const result = yield* Fiber.join(fiber);
          expect(result._tag).toBe("Left");
          expect(fetcher).toHaveBeenCalledTimes(1);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
    } finally {
      fetcher.mockRestore();
    }
  },
);

test("only HTP replaces stray windows-1252 bytes; Dutcher and C&S stay strict", async () => {
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        new Response(
          Buffer.concat([
            Buffer.from("<html><body>"),
            Buffer.from([0x34, 0xd7, 0x34]),
            Buffer.from("</body></html>"),
          ]),
          {
            headers: { "Content-Type": "text/html" },
          },
        ),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cstruck = yield* Effect.fork(
          Effect.either(fetchCstruckPage(CSTRUCK_STORE)),
        );
        const dutchers = yield* Effect.fork(
          Effect.either(fetchDutchersPage(DUTCHERS_STORE, pass)),
        );
        const htp = yield* Effect.fork(
          Effect.either(fetchHtpPage(htpStoreUrl(HTP_SUPPLIERS[0]))),
        );
        yield* TestClock.adjust("12 seconds");
        expect((yield* Fiber.join(cstruck))._tag).toBe("Left");
        expect((yield* Fiber.join(dutchers))._tag).toBe("Left");
        const result = yield* Fiber.join(htp);
        expect(result._tag === "Right" && result.right).toBe(
          "<html><body>4�4</body></html>",
        );
        expect(fetcher).toHaveBeenCalledTimes(3);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
  } finally {
    fetcher.mockRestore();
  }
});

test.each([1, 2, 80])(
  "HTTP allowlist accepts exact unsorted listing page %i",
  async (page) => {
    const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(cstruckFixture("unfiltered-1"), {
        headers: { "Content-Type": "text/html" },
      }),
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            fetchCstruckPage(htpListingUrl(CSTRUCK_STORE_REF, page)),
          );
          yield* TestClock.adjust("4 seconds");
          expect(yield* Fiber.join(fiber)).toContain("C&S Truck Sales");
          expect(fetcher).toHaveBeenCalledTimes(1);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
    } finally {
      fetcher.mockRestore();
    }
  },
);

const EVOMI_US_PROXY =
  "http://evomiuser:secretPass99_country-US@core-residential.evomi.com:1000";
const NON_EVOMI_PROXY = "http://user_other:otherPass99@proxy.example.com:8080";
const CLIENT_CHALLENGE_HTML =
  "<!doctype html><html><head><title>Client Challenge</title></head><body>JavaScript is disabled in your browser.</body></html>";
const OK_HTML = "<!doctype html><html><body>ok</body></html>";

function proxyOf(init?: RequestInit): string | undefined {
  if (!init || !("proxy" in init)) return undefined;
  return typeof init.proxy === "string" ? init.proxy : undefined;
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  return new Headers(init.headers).get(name);
}

describe("HeavyTruckParts family Evomi sticky proxy routing", () => {
  test("routes heavytruckparts, cstruck, and dutchers through sticky Evomi proxy when INGESTION_PROXY_URL is set and falls back to direct when unset", async () => {
    const seen: {
      url: string;
      proxy: string | undefined;
      ua: string | null;
    }[] = [];
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          seen.push({
            url: String(input),
            proxy: proxyOf(init),
            ua: headerOf(init, "user-agent"),
          });
          return new Response(OK_HTML, {
            headers: { "Content-Type": "text/html" },
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const prevEnv = process.env.INGESTION_PROXY_URL;
    const htpUrl = htpStoreUrl(HTP_SUPPLIERS[0]);
    const session = {
      ...BrowserProfiles.createSession(),
      sessionId: "htp11111",
    };
    try {
      process.env.INGESTION_PROXY_URL = EVOMI_US_PROXY;
      await BrowserProfiles.withSession(
        () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const f1 = yield* Effect.fork(fetchHtpPage(htpUrl));
              const f2 = yield* Effect.fork(fetchCstruckPage(CSTRUCK_STORE));
              const f3 = yield* Effect.fork(
                fetchDutchersPage(DUTCHERS_STORE, pass),
              );
              const f4 = yield* Effect.fork(
                fetchDutchersPage(DUTCHERS_SCOPE, pass),
              );
              yield* TestClock.adjust("16 seconds");
              expect(yield* Fiber.join(f1)).toBe(OK_HTML);
              expect(yield* Fiber.join(f2)).toBe(OK_HTML);
              expect(yield* Fiber.join(f3)).toBe(OK_HTML);
              expect(yield* Fiber.join(f4)).toBe(OK_HTML);
            }).pipe(Effect.provide(TestContext.TestContext)),
          ),
        session,
      );

      const expectedSticky =
        "http://evomiuser:secretPass99_country-US_session-htp11111@core-residential.evomi.com:1000/";
      expect(seen.map((entry) => entry.url)).toEqual([
        htpUrl,
        CSTRUCK_STORE,
        DUTCHERS_STORE,
        DUTCHERS_SCOPE,
      ]);
      expect(seen.map((entry) => entry.proxy)).toEqual([
        expectedSticky,
        expectedSticky,
        expectedSticky,
        expectedSticky,
      ]);
      expect(
        seen.every((entry) => entry.ua === session.profile.userAgent),
      ).toBe(true);

      seen.length = 0;
      delete process.env.INGESTION_PROXY_URL;
      await Effect.runPromise(
        Effect.gen(function* () {
          const f1 = yield* Effect.fork(fetchHtpPage(htpUrl));
          const f2 = yield* Effect.fork(fetchCstruckPage(CSTRUCK_STORE));
          const f3 = yield* Effect.fork(
            fetchDutchersPage(DUTCHERS_STORE, pass),
          );
          yield* TestClock.adjust("12 seconds");
          expect(yield* Fiber.join(f1)).toBe(OK_HTML);
          expect(yield* Fiber.join(f2)).toBe(OK_HTML);
          expect(yield* Fiber.join(f3)).toBe(OK_HTML);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(seen.map((entry) => entry.proxy)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    } finally {
      if (prevEnv === undefined) delete process.env.INGESTION_PROXY_URL;
      else process.env.INGESTION_PROXY_URL = prevEnv;
      fetcher.mockRestore();
    }
  });

  const rotationCases: readonly [
    string,
    (
      proxySession: ReturnType<typeof createHeavyTruckPartsProxySession>,
    ) => Effect.Effect<string, unknown>,
  ][] = [
    [
      "heavytruckparts",
      (proxySession) =>
        fetchHtpPage(htpStoreUrl(HTP_SUPPLIERS[0]), pass, { proxySession }),
    ],
    [
      "cstruck",
      (proxySession) => fetchCstruckPage(CSTRUCK_STORE, pass, { proxySession }),
    ],
    [
      "dutchers",
      (proxySession) =>
        fetchDutchersPage(DUTCHERS_STORE, pass, { proxySession }),
    ],
  ];

  test.each(rotationCases)(
    "%s rotates Evomi sticky session on HTTP 403 without Retry-After and keeps the rotated session for subsequent pages",
    async (_label, readWithSession) => {
      const seenProxies: (string | undefined)[] = [];
      let call = 0;
      const fetcher = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          async (_input: RequestInfo | URL, init?: RequestInit) => {
            call += 1;
            seenProxies.push(proxyOf(init));
            if (call === 1) {
              return new Response("Forbidden", {
                status: 403,
                headers: { "Content-Type": "text/html" },
              });
            }
            return new Response(OK_HTML, {
              headers: { "Content-Type": "text/html" },
            });
          },
          { preconnect: globalThis.fetch.preconnect },
        ),
      );
      const initial = {
        ...BrowserProfiles.createSession(),
        sessionId: "init0001",
      };
      let rotatedCount = 0;
      try {
        await BrowserProfiles.withSession(
          () =>
            Effect.runPromise(
              Effect.gen(function* () {
                const proxySession = createHeavyTruckPartsProxySession({
                  proxy: EVOMI_US_PROXY,
                  createSession: () => ({
                    ...BrowserProfiles.createSession(),
                    sessionId: `rot0000${++rotatedCount}`,
                  }),
                });
                const first = yield* Effect.fork(readWithSession(proxySession));
                yield* TestClock.adjust("8 seconds");
                expect(yield* Fiber.join(first)).toBe(OK_HTML);

                const second = yield* Effect.fork(
                  readWithSession(proxySession),
                );
                yield* TestClock.adjust("4 seconds");
                expect(yield* Fiber.join(second)).toBe(OK_HTML);
              }).pipe(Effect.provide(TestContext.TestContext)),
            ),
          initial,
        );
        expect(seenProxies).toEqual([
          "http://evomiuser:secretPass99_country-US_session-init0001@core-residential.evomi.com:1000/",
          "http://evomiuser:secretPass99_country-US_session-rot00001@core-residential.evomi.com:1000/",
          "http://evomiuser:secretPass99_country-US_session-rot00001@core-residential.evomi.com:1000/",
        ]);
      } finally {
        fetcher.mockRestore();
      }
    },
  );

  test("respects Retry-After on HTTP 403, bounds retries per request and rotations per chunk, and does not rotate non-Evomi proxies", async () => {
    let calls = 0;
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          calls += 1;
          return new Response("Forbidden", {
            status: 403,
            headers: { "Content-Type": "text/html", "Retry-After": "60" },
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.either(
              fetchCstruckPage(CSTRUCK_STORE, pass, { proxy: EVOMI_US_PROXY }),
            ),
          );
          yield* TestClock.adjust("4 seconds");
          const result = yield* Fiber.join(fiber);
          expect(result._tag).toBe("Left");
          expect(calls).toBe(1);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
    } finally {
      fetcher.mockRestore();
    }

    // Non-Evomi proxy: no rotation on 403.
    calls = 0;
    const nonEvomiFetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          calls += 1;
          return new Response("Forbidden", {
            status: 403,
            headers: { "Content-Type": "text/html" },
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.either(
              fetchCstruckPage(CSTRUCK_STORE, pass, { proxy: NON_EVOMI_PROXY }),
            ),
          );
          yield* TestClock.adjust("4 seconds");
          expect((yield* Fiber.join(fiber))._tag).toBe("Left");
          expect(calls).toBe(1);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
    } finally {
      nonEvomiFetch.mockRestore();
    }

    // Persistent 403 without Retry-After stops at per-request retry cap and per-chunk rotation cap.
    const sessions: (string | undefined)[] = [];
    let next = 0;
    const persistent403 = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          sessions.push(proxyOf(init)?.match(/_session-([a-z0-9]+)/)?.[1]);
          return new Response("Forbidden", {
            status: 403,
            headers: { "Content-Type": "text/html" },
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      await BrowserProfiles.withSession(
        () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const proxySession = createHeavyTruckPartsProxySession({
                proxy: EVOMI_US_PROXY,
                createSession: () => ({
                  ...BrowserProfiles.createSession(),
                  sessionId: `cap0000${++next}`,
                }),
              });
              for (let page = 0; page < 3; page += 1) {
                const fiber = yield* Effect.fork(
                  Effect.either(
                    fetchDutchersPage(DUTCHERS_STORE, pass, { proxySession }),
                  ),
                );
                yield* TestClock.adjust("16 seconds");
                expect((yield* Fiber.join(fiber))._tag).toBe("Left");
              }
            }).pipe(Effect.provide(TestContext.TestContext)),
          ),
        { ...BrowserProfiles.createSession(), sessionId: "cap00000" },
      );
      // Page 1: initial + 2 rotations = 3 calls; Page 2: current + 2 rotations = 3 calls (cap=4 reached); Page 3: 1 call (0 rotations left).
      expect(HTP_PROXY_MAX_RETRIES_PER_REQUEST).toBe(2);
      expect(sessions).toEqual([
        "cap00000",
        "cap00001",
        "cap00002",
        "cap00002",
        "cap00003",
        "cap00004",
        "cap00004",
      ]);
    } finally {
      persistent403.mockRestore();
    }
  });

  test("rotates sticky Evomi session on HTTP 200 Client Challenge JS stub and never returns challenge HTML", async () => {
    const seenProxies: (string | undefined)[] = [];
    let attempt = 0;
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          attempt += 1;
          seenProxies.push(proxyOf(init));
          if (attempt === 1) {
            return new Response(CLIENT_CHALLENGE_HTML, {
              status: 200,
              headers: { "Content-Type": "text/html" },
            });
          }
          return new Response(OK_HTML, {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    let next = 0;
    try {
      const html = await BrowserProfiles.withSession(
        () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const fiber = yield* Effect.fork(
                fetchHtpPage(htpStoreUrl(HTP_SUPPLIERS[0]), pass, {
                  proxy: EVOMI_US_PROXY,
                  createSession: () => ({
                    ...BrowserProfiles.createSession(),
                    sessionId: `chal000${++next}`,
                  }),
                }),
              );
              yield* TestClock.adjust("8 seconds");
              return yield* Fiber.join(fiber);
            }).pipe(Effect.provide(TestContext.TestContext)),
          ),
        { ...BrowserProfiles.createSession(), sessionId: "chal0000" },
      );
      expect(html).toBe(OK_HTML);
      expect(seenProxies).toEqual([
        "http://evomiuser:secretPass99_country-US_session-chal0000@core-residential.evomi.com:1000/",
        "http://evomiuser:secretPass99_country-US_session-chal0001@core-residential.evomi.com:1000/",
      ]);
    } finally {
      fetcher.mockRestore();
    }

    // Without a rotatable proxy, a Client Challenge fails closed and never returns the stub.
    const directChallenge = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(CLIENT_CHALLENGE_HTML, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    try {
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.either(fetchCstruckPage(CSTRUCK_STORE, pass, { proxy: "" })),
          );
          yield* TestClock.adjust("4 seconds");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(outcome._tag).toBe("Left");
      if (outcome._tag === "Left") {
        expect(outcome.left.message).toContain("Client Challenge");
      }
      expect(directChallenge).toHaveBeenCalledTimes(1);
    } finally {
      directChallenge.mockRestore();
    }
  });

  test("retries transient proxy tunnel ECONNRESET once and redacts proxy credentials from all three provider errors", async () => {
    let transientCalls = 0;
    const transientFetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          transientCalls += 1;
          if (transientCalls === 1) {
            throw new Error(
              `ECONNRESET: The socket connection was closed unexpectedly via ${EVOMI_US_PROXY}`,
            );
          }
          return new Response(OK_HTML, {
            headers: { "Content-Type": "text/html" },
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      const html = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            fetchCstruckPage(CSTRUCK_STORE, pass, { proxy: EVOMI_US_PROXY }),
          );
          yield* TestClock.adjust("4 seconds");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(html).toBe(OK_HTML);
      expect(transientCalls).toBe(2);
    } finally {
      transientFetch.mockRestore();
    }

    const stickySession = {
      ...BrowserProfiles.createSession(),
      sessionId: "leak9999",
    };
    const stickyUrl =
      "http://evomiuser:secretPass99_country-US_session-leak9999@core-residential.evomi.com:1000/";
    const failingFetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          throw new Error(
            `Proxy tunnel failed for ${stickyUrl} (pw secretPass99_country-US)`,
          );
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      const results = await BrowserProfiles.withSession(
        () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const f1 = yield* Effect.fork(
                Effect.either(
                  fetchHtpPage(htpStoreUrl(HTP_SUPPLIERS[0]), pass, {
                    proxy: EVOMI_US_PROXY,
                  }),
                ),
              );
              const f2 = yield* Effect.fork(
                Effect.either(
                  fetchCstruckPage(CSTRUCK_STORE, pass, {
                    proxy: EVOMI_US_PROXY,
                  }),
                ),
              );
              const f3 = yield* Effect.fork(
                Effect.either(
                  fetchDutchersPage(DUTCHERS_STORE, pass, {
                    proxy: EVOMI_US_PROXY,
                  }),
                ),
              );
              yield* TestClock.adjust("12 seconds");
              return [
                yield* Fiber.join(f1),
                yield* Fiber.join(f2),
                yield* Fiber.join(f3),
              ];
            }).pipe(Effect.provide(TestContext.TestContext)),
          ),
        stickySession,
      );
      for (const result of results) {
        expect(result._tag).toBe("Left");
        if (result._tag === "Left") {
          expect(result.left.message).not.toContain("evomiuser");
          expect(result.left.message).not.toContain("secretPass99");
          expect(result.left.message).not.toContain("leak9999");
          expect(result.left.message).toContain("[REDACTED_PROXY]");
        }
      }
    } finally {
      failingFetch.mockRestore();
    }
  });

  test("cstruck and dutchers store owner errors include response title and byte diagnostics", () => {
    const unexpectedHtml =
      "<html><head><title>Unexpected Maintenance</title></head><body>Temporarily offline</body></html>";
    expect(() => parseCstruckStore(unexpectedHtml)).toThrow(
      /C&S store owner, published address or phone changed \(bytes=\d+, title="Unexpected Maintenance"/,
    );
    expect(() => parseDutchersStore(unexpectedHtml)).toThrow(
      /Dutcher HTP physical owner, address or heavy division changed \(bytes=\d+, title="Unexpected Maintenance"/,
    );
  });
});
