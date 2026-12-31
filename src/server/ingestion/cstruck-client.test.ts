import { describe, expect, spyOn, test } from "bun:test";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import { fetchHtpPage } from "./heavytruckparts-connector";
import { parseHtpPage, parseHtpStore } from "./heavytruckparts-catalog";
import { HTP_SUPPLIERS, htpStoreUrl } from "./heavytruckparts-yard-metadata";
import { fetchCstruckPage } from "./cstruck-client";
import { parseCstruckPage, parseCstruckStore } from "./cstruck-parser";
import { fetchDutchersPage } from "./dutchers-client";
import { parseDutchersPage } from "./dutchers-parser";
import { parseDutchersScope, parseDutchersStore } from "./dutchers-scope";
import { CSTRUCK_STORE, CSTRUCK_STORE_REF } from "./cstruck-yard-metadata";
import { htpListingUrl, htpSliceUrl } from "./heavytruckparts-yard-metadata";
import { DUTCHERS_SCOPE, DUTCHERS_STORE } from "./dutchers-yard-metadata";
import { cstruckFixture } from "./cstruck-test-fixtures";
import { validationRejectionKind } from "./ingestion-validation";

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
  "all three HTP sources share one serial gate and 1.5 completed seconds after HTTP %i",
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
          yield* TestClock.adjust("1499 millis");
          expect(fetcher).toHaveBeenCalledTimes(1);
          yield* TestClock.adjust("1 millis");
          expect(fetcher).toHaveBeenCalledTimes(2);
          yield* TestClock.adjust("1500 millis");
          expect(fetcher).toHaveBeenCalledTimes(3);
          yield* TestClock.adjust("1500 millis");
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
          yield* TestClock.adjust("1500 millis");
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
        yield* TestClock.adjust("4500 millis");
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
          yield* TestClock.adjust("1500 millis");
          expect(yield* Fiber.join(fiber)).toContain("C&S Truck Sales");
          expect(fetcher).toHaveBeenCalledTimes(1);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
    } finally {
      fetcher.mockRestore();
    }
  },
);

function buildClientChallengeStub(targetBytes: number): string {
  const prefix =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Client Challenge</title><script>window.__htpChallenge="';
  const suffix =
    '";</script></head><body><script>document.cookie="htp_c=1";</script><noscript><h1>JavaScript is disabled in your browser.</h1><p>Please enable JavaScript to continue.</p></noscript></body></html>';
  const padBytes =
    targetBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  if (padBytes < 0) {
    throw new Error(`Target size ${targetBytes} is smaller than stub envelope`);
  }
  return prefix + "a".repeat(padBytes) + suffix;
}

const CLIENT_CHALLENGE_1518 = buildClientChallengeStub(1518);
const JS_DISABLED_CHALLENGE_STUB =
  "<!doctype html><html><head><title>Verification Required</title></head><body><script>var challenge = true;</script><noscript>JavaScript is disabled in your browser. Please enable JavaScript to continue.</noscript></body></html>";

describe("HeavyTruckParts family HTTP 200 Client Challenge classification", () => {
  test("rejects 1,518-byte HTTP 200 Client Challenge stubs as blocked responses across heavytruckparts, cstruck, and dutchers", async () => {
    expect(Buffer.byteLength(CLIENT_CHALLENGE_1518)).toBe(1518);
    const crest = HTP_SUPPLIERS.find((supplier) => supplier.code === "crest");
    if (!crest) throw new Error("Crest supplier missing");
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () =>
          new Response(CLIENT_CHALLENGE_1518, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=UTF-8",
              Server: "cloudflare",
              "CF-Ray": "9a1b2c3d4e5f-IAD",
            },
          }),
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      const results = await Effect.runPromise(
        Effect.gen(function* () {
          const htp = yield* Effect.fork(
            Effect.either(fetchHtpPage(htpListingUrl(crest, 8))),
          );
          const cstruck = yield* Effect.fork(
            Effect.either(fetchCstruckPage(CSTRUCK_STORE)),
          );
          const dutchersStore = yield* Effect.fork(
            Effect.either(fetchDutchersPage(DUTCHERS_STORE, pass)),
          );
          const dutchersScope = yield* Effect.fork(
            Effect.either(fetchDutchersPage(DUTCHERS_SCOPE, pass)),
          );
          yield* TestClock.adjust("6 seconds");
          return [
            yield* Fiber.join(htp),
            yield* Fiber.join(cstruck),
            yield* Fiber.join(dutchersStore),
            yield* Fiber.join(dutchersScope),
          ];
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(fetcher).toHaveBeenCalledTimes(4);
      for (const result of results) {
        expect(result._tag).toBe("Left");
        if (result._tag !== "Left") continue;
        expect(validationRejectionKind(result.left)).toBeNull();
        expect(result.left.message).toContain(
          "Blocked by HTTP 200 Client Challenge interstitial",
        );
        expect(result.left.message).toContain("bytes=1518");
        expect(result.left.message).toContain('title="Client Challenge"');
        expect(result.left.message).toContain(
          'snippet="JavaScript is disabled in your browser. Please enable JavaScript to continue."',
        );
        expect(result.left.message).toContain("cf-ray=9a1b2c3d4e5f-IAD");
        expect(result.left.message).not.toContain("__htpChallenge");
        expect(result.left.message).not.toContain("owner");
        expect(result.left.message).not.toContain("address");
        expect(result.left.message).not.toContain("inventory region");
      }
    } finally {
      fetcher.mockRestore();
    }
  });

  test("recognizes JS-disabled Client Challenge interstitials without the exact title and ignores >16 KiB pages", async () => {
    const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JS_DISABLED_CHALLENGE_STUB, {
        status: 200,
        headers: {
          "Content-Type": "text/html",
          "CF-Ray": "7f8e9d0c1b2a-EWR",
        },
      }),
    );
    try {
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.either(fetchCstruckPage(CSTRUCK_STORE)),
          );
          yield* TestClock.adjust("1500 millis");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(outcome._tag).toBe("Left");
      if (outcome._tag === "Left") {
        expect(validationRejectionKind(outcome.left)).toBeNull();
        expect(outcome.left.message).toContain(
          "Blocked by HTTP 200 Client Challenge interstitial",
        );
        expect(outcome.left.message).toContain(
          `bytes=${Buffer.byteLength(JS_DISABLED_CHALLENGE_STUB)}`,
        );
        expect(outcome.left.message).toContain('title="Verification Required"');
        expect(outcome.left.message).toContain("cf-ray=7f8e9d0c1b2a-EWR");
      }
    } finally {
      fetcher.mockRestore();
    }

    const oversizedNormalPage = `<!doctype html><html><head><title>Client Challenge</title></head><body>${"x".repeat(17 * 1024)}</body></html>`;
    const largeFetch = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(oversizedNormalPage, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    try {
      const html = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(fetchCstruckPage(CSTRUCK_STORE));
          yield* TestClock.adjust("1500 millis");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(html).toBe(oversizedNormalPage);
    } finally {
      largeFetch.mockRestore();
    }
  });

  test("parsers reject a 1,518-byte Client Challenge stub as a block and include HTML diagnostics on genuine owner mismatches", () => {
    const crest = HTP_SUPPLIERS.find((supplier) => supplier.code === "crest");
    if (!crest) throw new Error("Crest supplier missing");
    const listingPage8 = { kind: "listing", page: 8 } as const;

    for (const run of [
      () => parseHtpStore(CLIENT_CHALLENGE_1518, crest),
      () => parseHtpPage(CLIENT_CHALLENGE_1518, crest, listingPage8),
      () => parseCstruckStore(CLIENT_CHALLENGE_1518),
      () => parseCstruckPage(CLIENT_CHALLENGE_1518, listingPage8),
      () => parseDutchersStore(CLIENT_CHALLENGE_1518),
      () => parseDutchersScope(CLIENT_CHALLENGE_1518),
      () => parseDutchersPage(CLIENT_CHALLENGE_1518, listingPage8),
    ]) {
      expect(run).toThrow(
        /Blocked by HTTP 200 Client Challenge interstitial \(bytes=1518, title="Client Challenge", snippet="JavaScript is disabled in your browser\. Please enable JavaScript to continue\."\)/,
      );
    }

    const unexpectedHtml =
      "<html><head><title>Unexpected Maintenance</title></head><body><script>var hidden = 1;</script><p>Temporarily offline</p></body></html>";
    expect(() => parseCstruckStore(unexpectedHtml)).toThrow(
      /C&S store owner, published address or phone changed \(bytes=\d+, title="Unexpected Maintenance", snippet="Temporarily offline"\)/,
    );
    expect(() => parseDutchersStore(unexpectedHtml)).toThrow(
      /Dutcher HTP physical owner, address or heavy division changed \(bytes=\d+, title="Unexpected Maintenance", snippet="Temporarily offline"\)/,
    );
    expect(() => parseDutchersScope(unexpectedHtml)).toThrow(
      /Dutcher native purchased-for-parts assertion, operator address or directly published store changed \(bytes=\d+, title="Unexpected Maintenance", snippet="Temporarily offline"\)/,
    );
  });
});
