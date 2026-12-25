import { afterEach, expect, test } from "bun:test";
import { Effect, Either, Fiber, TestClock, TestContext } from "effect";
import {
  AVIATION_MID_CRAWL_403_COOLDOWN,
  fetchAviationPage,
} from "./aviation-client";
import { ProviderFailure } from "./provider-failure";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { AVIATION_ROOT } from "./aviation-yard-metadata";
import { deferralForBodyStall } from "./provider-refusal-test-support";
import { SHARED_LANE_DEFERRAL_COOLDOWN } from "./shared-provider-host";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

test("Aviation refuses redirects, partial bodies, foreign MIME and malformed UTF-8 without retry", async () => {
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
      Effect.runPromise(fetchAviationPage(AVIATION_ROOT)),
    ).rejects.toThrow("prior inventory is preserved");
    expect(requests).toBe(1);
  }
});

test("Aviation does not fetch hidden inventory failures, donor details, images or foreign routes", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return new Response("unexpected");
    },
    { preconnect: original.preconnect },
  );
  for (const url of [
    "https://aviationauto.com/inventory/",
    "https://aviationauto.com/used-parts/ACURA/ILX/RR116/2020",
    "https://example.com/parts/",
    "https://aviationauto.com/used-parts/ACURA?all=1",
  ])
    await expect(Effect.runPromise(fetchAviationPage(url))).rejects.toThrow(
      "outside the finite",
    );
  expect(requests).toBe(0);
});

test.each([
  { status: 429, kind: "rate-limited" },
  { status: 500, kind: "origin-unavailable" },
  { status: 502, kind: "origin-unavailable" },
  { status: 503, kind: "origin-unavailable" },
  { status: 504, kind: "origin-unavailable" },
])(
  "Aviation HTTP $status defers through the shared $kind refusal path with the shared-lane cooldown",
  async ({ status, kind }) => {
    globalThis.fetch = Object.assign(
      async () =>
        new Response("busy", {
          status,
          headers: { "content-type": "text/html", "retry-after": "30" },
        }),
      { preconnect: original.preconnect },
    );
    const result = await Effect.runPromise(
      Effect.either(fetchAviationPage(AVIATION_ROOT)),
    );
    expect(result._tag).toBe("Left");
    if (result._tag !== "Left") return;
    expect(result.left).toBeInstanceOf(ProviderRefusedDeferred);
    if (!(result.left instanceof ProviderRefusedDeferred)) return;
    expect(result.left.failure).toBeInstanceOf(ProviderFailure);
    expect(result.left.failure).toMatchObject({
      fault: { kind, status, retryAfterMs: 30_000 },
    });
    expect(ProviderChunkClock.cooldownOf(result.left)).toEqual({
      ...SHARED_LANE_DEFERRAL_COOLDOWN,
      retryAfterMs: 30_000,
    });
  },
);

test("an Aviation page that does not answer in 20 s defers through the shared timeout path", async () => {
  // Nov 30 07:11 to 07:13: BUICK/CASCADA, BMW_X3 and BMW_X5 each timed out
  // once and the chunk failed twice in seconds before the source stopped.
  let aborted = false;
  globalThis.fetch = Object.assign(
    (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
    { preconnect: original.preconnect },
  );
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.either(fetchAviationPage(AVIATION_ROOT)),
      );
      yield* TestClock.adjust("20 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result._tag).toBe("Left");
  if (result._tag !== "Left") return;
  const deferral = ProviderChunkClock.deferralOf(result.left);
  expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("timed out");
  // The run keeps the urg:aws lane Calton and Scotts share while it waits.
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    delayMs: 5 * 60_000,
    doubling: true,
    limitMs: 15 * 60_000,
    retryAfterMs: 0,
  });
  expect(aborted).toBe(true);
});

// The request's own timer also aborts the body, so it must not fire before
// the page deadline: a body that stalls past 20 s defers like a header timeout.
test("an Aviation page whose body stalls past 20 s defers through the shared timeout path", async () => {
  const { deferral, error } = await deferralForBodyStall(
    fetchAviationPage(AVIATION_ROOT),
    "text/html",
  );
  expect(error).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("within 20 s (timed out)");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    ...SHARED_LANE_DEFERRAL_COOLDOWN,
    retryAfterMs: 0,
  });
});

test("Aviation HTTP 403 fails closed by default with refusal diagnostics and defers mid-crawl with 10-minute cooldown", async () => {
  const modelUrl = "https://aviationauto.com/used-parts/ACURA/ILX";
  const blockedHeaders = {
    "content-type": "text/html",
    server: "nginx/1.28.3 (Ubuntu)",
    "wpo-cache-status": "not cached",
    "x-urg-storage": "LOCAL-GP3",
  };

  let calls = 0;
  const coldResponse = new Response("<h1>403 Forbidden</h1>", {
    status: 403,
    headers: blockedHeaders,
  });
  globalThis.fetch = Object.assign(
    async () => {
      calls++;
      return coldResponse;
    },
    { preconnect: original.preconnect },
  );
  const cold = await Effect.runPromise(
    Effect.either(fetchAviationPage(AVIATION_ROOT)),
  );
  expect(calls).toBe(1);
  expect(coldResponse.body?.locked).toBe(false);
  expect(Either.isLeft(cold)).toBe(true);
  if (Either.isLeft(cold)) {
    expect(cold.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
    expect(cold.left.message).toContain("received 403");
    expect(cold.left.message).toContain("server=nginx/1.28.3 (Ubuntu)");
    expect(cold.left.message).toContain("x-urg-storage=LOCAL-GP3");
    expect(cold.left.message).toContain("403 Forbidden");
  }

  calls = 0;
  const midResponse = new Response("<h1>403 Forbidden</h1>", {
    status: 403,
    headers: blockedHeaders,
  });
  globalThis.fetch = Object.assign(
    async () => {
      calls++;
      return midResponse;
    },
    { preconnect: original.preconnect },
  );
  const mid = await Effect.runPromise(
    Effect.either(fetchAviationPage(modelUrl, { deferHttp403: true })),
  );
  expect(calls).toBe(1);
  expect(midResponse.body?.locked).toBe(false);
  expect(Either.isLeft(mid)).toBe(true);
  if (Either.isLeft(mid)) {
    expect(mid.left).toBeInstanceOf(ProviderNotReadyDeferred);
    if (!(mid.left instanceof ProviderNotReadyDeferred)) return;
    expect(ProviderChunkClock.cooldownOf(mid.left)).toEqual({
      ...AVIATION_MID_CRAWL_403_COOLDOWN,
      retryAfterMs: 0,
    });
    expect(mid.left.message).toContain(modelUrl);
    expect(mid.left.message).toContain("wpo-cache-status=not cached");
    expect(mid.left.message).toContain("x-urg-storage=LOCAL-GP3");
  }
});
