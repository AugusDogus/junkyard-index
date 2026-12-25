import { afterEach, expect, test } from "bun:test";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { fetchRohnerPage } from "./rohner-client";
import { ROHNER_CATALOG } from "./rohner-yard-metadata";
import { deferralForBodyStall } from "./provider-refusal-test-support";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;

test.each<ResponseInit>([
  { status: 403, headers: { "content-type": "text/html" } },
  {
    status: 302,
    headers: { "content-type": "text/html", location: "https://example.com/" },
  },
  { status: 206, headers: { "content-type": "text/html" } },
  { headers: { "content-type": "application/json" } },
  {
    headers: { "content-type": "text/html", "content-range": "bytes 0-10/100" },
  },
  { headers: { "content-type": "text/html", "content-length": "1" } },
])(
  "Rohner rejects incomplete or redirected response envelopes without replay (%#)",
  async (init) => {
    let requests = 0;
    globalThis.fetch = Object.assign(
      async () => {
        requests++;
        return new Response("<html></html>", init);
      },
      { preconnect: originalFetch.preconnect },
    );
    await expect(
      Effect.runPromise(fetchRohnerPage(ROHNER_CATALOG, gate)),
    ).rejects.toThrow("previous inventory is preserved");
    expect(requests).toBe(1);
  },
);

test("Rohner does not retry network failures, foreign final URLs, oversized bodies or invalid UTF-8", async () => {
  for (const mode of ["network", "url", "bytes", "utf8"]) {
    let requests = 0;
    globalThis.fetch = Object.assign(
      async () => {
        requests++;
        if (mode === "network") throw new TypeError("Network unavailable");
        const response = new Response(
          mode === "bytes"
            ? "x".repeat(2 * 1024 * 1024 + 1)
            : mode === "utf8"
              ? new Uint8Array([255])
              : "<html></html>",
          { headers: { "content-type": "text/html" } },
        );
        if (mode === "url")
          Object.defineProperty(response, "url", {
            value: "https://example.com/",
          });
        return response;
      },
      { preconnect: originalFetch.preconnect },
    );
    await expect(
      Effect.runPromise(fetchRohnerPage(ROHNER_CATALOG, gate)),
    ).rejects.toThrow("previous inventory is preserved");
    expect(requests).toBe(1);
  }
});

test("Rohner rejects unpublished destinations before the request gate", async () => {
  let gated = 0;
  const guarded = <A, E, R>(request: Effect.Effect<A, E, R>) => {
    gated++;
    return request;
  };
  for (const url of [
    "https://example.com/shop/aa0304/",
    "https://rohnersautoparts.com/shop/",
    "https://rohnersautoparts.com/shop/../",
    "https://rohnersautoparts.com/shop/aa0304/?x=1",
    "https://rohnersautoparts.com/shop/page/2/?product-categories=parts",
  ])
    await expect(
      Effect.runPromise(fetchRohnerPage(url, guarded)),
    ).rejects.toThrow("outside the bounded native vehicle catalog");
  expect(gated).toBe(0);
});

test("a Rohner catalog page that does not answer in 20 s defers through the shared timeout path", async () => {
  // Nov 30 07:00 and 09:02: the catalog page timed out three times within a
  // minute each run, and both runs failed for the day.
  globalThis.fetch = Object.assign(
    (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
    { preconnect: originalFetch.preconnect },
  );
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.either(fetchRohnerPage(ROHNER_CATALOG, gate)),
      );
      yield* TestClock.adjust("20 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result._tag).toBe("Left");
  if (result._tag !== "Left") return;
  const deferral = ProviderChunkClock.deferralOf(result.left);
  expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("Rohner " + ROHNER_CATALOG);
  expect(deferral?.message).toContain("timed out");
});

// The request's own timer also aborts the body, so it must not fire before
// the page deadline: a body that stalls past 20 s defers like a header timeout.
test("a Rohner catalog page whose body stalls past 20 s defers through the shared timeout path", async () => {
  const { deferral, error } = await deferralForBodyStall(
    fetchRohnerPage(ROHNER_CATALOG, gate),
    "text/html",
  );
  expect(error).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("within 20 s (timed out)");
});
