import { afterEach, expect, test } from "bun:test";
import { Clock, Effect, Either, Fiber, TestClock, TestContext } from "effect";
import {
  JIMSIMPORT_MID_CRAWL_403_COOLDOWN,
  JIMSIMPORT_REQUEST_GAP_MS,
  jimsimportRequestGate,
  readJimsimportPage,
} from "./jimsimport-client";
import {
  JIMSIMPORT_ORIGIN,
  JIMSIMPORT_OWNER,
} from "./jimsimport-yard-metadata";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import {
  deferralForRefusal,
  deferralForTimeout,
  SHARED_REFUSALS,
} from "./provider-refusal-test-support";
import { SHARED_LANE_DEFERRAL_COOLDOWN } from "./shared-provider-host";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

// Jim's Import shares the URG AWS balancer that answered 503 on Dec 1, and
// its pages time out at 20 s. HTTP 429, a 5xx and a timeout defer the chunk
// through the shared client with the shared-lane cooldown.
test.each(SHARED_REFUSALS)(
  "Jim's Import $label defers through the shared refusal path",
  async (refusal) => {
    const { deferral, requests, released } = await deferralForRefusal(
      readJimsimportPage(JIMSIMPORT_OWNER),
      refusal,
    );
    expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
    if (!(deferral instanceof ProviderRefusedDeferred)) return;
    expect(deferral.failure).toBeInstanceOf(ProviderFailure);
    expect(deferral.failure.fault).toEqual(refusal.fault);
    expect(ProviderChunkClock.cooldownOf(deferral)).toEqual({
      ...SHARED_LANE_DEFERRAL_COOLDOWN,
      retryAfterMs: refusal.fault.retryAfterMs ?? 0,
    });
    expect(requests).toBe(1);
    expect(released).toBe(true);
  },
);

test("a Jim's Import page that does not answer in 20 s defers through the shared timeout path", async () => {
  const { deferral, requests, aborted } = await deferralForTimeout(
    readJimsimportPage(JIMSIMPORT_OWNER),
    20_000,
  );
  expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("timed out");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    ...SHARED_LANE_DEFERRAL_COOLDOWN,
    retryAfterMs: 0,
  });
  expect(requests).toBe(1);
  expect(aborted).toBe(true);
});

test("Jim's Import shared request gate serializes callers with a 3.5-second gap", async () => {
  const starts: number[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const request = jimsimportRequestGate(
        Effect.gen(function* () {
          starts.push(yield* Clock.currentTimeMillis);
        }),
      );
      const first = yield* Effect.fork(request);
      const second = yield* Effect.fork(request);
      yield* TestClock.adjust(`${JIMSIMPORT_REQUEST_GAP_MS * 2} millis`);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(starts).toHaveLength(2);
  expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBe(JIMSIMPORT_REQUEST_GAP_MS);
});

test("Jim's Import defers mid-crawl HTTP 403 with bounded cooldown and diagnostics while keeping cold-start 403 and other 4xx fail-closed", async () => {
  const modelUrl = JIMSIMPORT_ORIGIN + "/used-parts/HYUNDAI/TIBURON";
  const diagnosticHeaders = {
    server: "nginx/1.28.3 (Ubuntu)",
    "cf-ray": "91234abcd-IAD",
    "cf-mitigated": "challenge",
    "x-urg-storage": "LOCAL-GP3",
    "x-amzn-errortype": "AccessDeniedException",
  };
  let calls = 0;
  const blocked = new Response(
    "<html><body><h1>403 Forbidden</h1><p>nginx</p></body></html>",
    { status: 403, headers: diagnosticHeaders },
  );
  globalThis.fetch = Object.assign(
    async () => {
      calls++;
      return blocked;
    },
    { preconnect: originalFetch.preconnect },
  );
  const deferred = await Effect.runPromise(
    Effect.either(readJimsimportPage(modelUrl, { deferHttp403: true })),
  );
  expect(calls).toBe(1);
  expect(blocked.body?.locked).toBe(false);
  expect(Either.isLeft(deferred)).toBe(true);
  if (Either.isLeft(deferred)) {
    expect(deferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    if (deferred.left instanceof ProviderNotReadyDeferred) {
      expect(ProviderChunkClock.cooldownOf(deferred.left)).toEqual({
        ...JIMSIMPORT_MID_CRAWL_403_COOLDOWN,
        retryAfterMs: 0,
      });
    }
    expect(deferred.left.message).toContain("server=nginx/1.28.3 (Ubuntu)");
    expect(deferred.left.message).toContain("cf-ray=91234abcd-IAD");
    expect(deferred.left.message).toContain("cf-mitigated=challenge");
    expect(deferred.left.message).toContain("x-urg-storage=LOCAL-GP3");
    expect(deferred.left.message).toContain(
      "x-amzn-errortype=AccessDeniedException",
    );
    expect(deferred.left.message).toContain("403 Forbidden");
  }

  // Cold-start 403 (default deferHttp403=false) stays fatal with diagnostics.
  let coldCalls = 0;
  const coldBlocked = new Response("Access Denied by WAF", {
    status: 403,
    headers: diagnosticHeaders,
  });
  globalThis.fetch = Object.assign(
    async () => {
      coldCalls++;
      return coldBlocked;
    },
    { preconnect: originalFetch.preconnect },
  );
  const cold = await Effect.runPromise(
    Effect.either(readJimsimportPage(JIMSIMPORT_OWNER)),
  );
  expect(coldCalls).toBe(1);
  expect(coldBlocked.body?.locked).toBe(false);
  expect(Either.isLeft(cold)).toBe(true);
  if (Either.isLeft(cold)) {
    expect(cold.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
    expect(cold.left.message).toContain("received HTTP403");
    expect(cold.left.message).toContain("server=nginx/1.28.3 (Ubuntu)");
    expect(cold.left.message).toContain("x-urg-storage=LOCAL-GP3");
    expect(cold.left.message).toContain("Access Denied by WAF");
  }

  // Other 4xx stay fatal even when mid-crawl 403 deferral is enabled.
  for (const status of [400, 404]) {
    let statusCalls = 0;
    const response = new Response("not found", {
      status,
      headers: { server: "nginx/1.28.3 (Ubuntu)" },
    });
    globalThis.fetch = Object.assign(
      async () => {
        statusCalls++;
        return response;
      },
      { preconnect: originalFetch.preconnect },
    );
    const result = await Effect.runPromise(
      Effect.either(readJimsimportPage(modelUrl, { deferHttp403: true })),
    );
    expect(statusCalls).toBe(1);
    expect(response.body?.locked).toBe(false);
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
      expect(result.left.message).toContain(`received HTTP${status}`);
      expect(result.left.message).toContain("server=nginx/1.28.3 (Ubuntu)");
      expect(result.left.message).toContain('snippet="not found"');
    }
  }
});
