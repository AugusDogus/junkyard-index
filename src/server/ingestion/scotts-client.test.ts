import { afterEach, expect, test } from "bun:test";
import { Clock, Effect, Either, Fiber, TestClock, TestContext } from "effect";
import {
  SCOTTS_MID_CRAWL_403_COOLDOWN,
  SCOTTS_REQUEST_GAP_MS,
  fetchScottsPage,
  scottsRequestGate,
} from "./scotts-client";
import { SCOTTS_ORIGIN, SCOTTS_ROOT } from "./scotts-yard-metadata";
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

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

// HTTP 429 defers instead (see the shared refusal tests below).
test("Scotts refuses denial, redirect, partial body and invalid UTF-8 without retry", async () => {
  const responses = [
    new Response("denied", { status: 403 }),
    new Response("moved", {
      status: 302,
      headers: { location: "https://example.com" },
    }),
    new Response("partial", {
      headers: { "content-type": "text/html", "content-range": "bytes0-7/99" },
    }),
    new Response("short", {
      headers: { "content-type": "text/html", "content-length": "100" },
    }),
    new Response(new Uint8Array([255]), {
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
      Effect.runPromise(fetchScottsPage(SCOTTS_ROOT)),
    ).rejects.toThrow("prior inventory is preserved");
    expect(requests).toBe(1);
  }
});

test("Scotts never fetches held arrivals, hidden APIs, donor leaves, images or foreign controls", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return new Response("unexpected");
    },
    { preconnect: original.preconnect },
  );
  for (const url of [
    SCOTTS_ROOT + "latest-arrivals/",
    SCOTTS_ROOT + "inventory/",
    SCOTTS_ROOT + "wp-admin/admin-ajax.php",
    SCOTTS_ROOT + "used-parts/ACURA/CL/200165/1997",
    SCOTTS_ROOT + "used-parts/ACURA?all=1",
    "https://example.com/used-parts/ACURA",
  ])
    await expect(Effect.runPromise(fetchScottsPage(url))).rejects.toThrow(
      "outside the finite",
    );
  expect(requests).toBe(0);
});

test("Scotts interruption aborts transport and releases a stalled response reader", async () => {
  let announce = () => {};
  const fetched = new Promise<void>((resolve) => {
    announce = resolve;
  });
  let cancelled = false;
  let signal: AbortSignal | null = null;
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal ?? null;
      announce();
      return new Response(stream, { headers: { "content-type": "text/html" } });
    },
    { preconnect: original.preconnect },
  );
  const fiber = Effect.runFork(fetchScottsPage(SCOTTS_ROOT));
  await fetched;
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(signal).toMatchObject({ aborted: true });
  expect(cancelled).toBe(true);
  expect(stream.locked).toBe(false);
});

// Dec 1: the URG AWS lane Scott's shares answered 503 from 07:33 to about
// 11:40 and Scott's failed its attempts. HTTP 429, a 5xx and a 20 s timeout now
// defer the chunk through the shared client with the shared-lane cooldown.
test.each(SHARED_REFUSALS)(
  "Scotts $label defers through the shared refusal path",
  async (refusal) => {
    const { deferral, requests, released } = await deferralForRefusal(
      fetchScottsPage(SCOTTS_ROOT),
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

test("a Scotts page that does not answer in 20 s defers through the shared timeout path", async () => {
  const { deferral, requests, aborted } = await deferralForTimeout(
    fetchScottsPage(SCOTTS_ROOT),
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

test("Scotts shared request gate serializes callers with a 5-second gap", async () => {
  const starts: number[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const request = scottsRequestGate(
        Effect.gen(function* () {
          starts.push(yield* Clock.currentTimeMillis);
        }),
      );
      const first = yield* Effect.fork(request);
      const second = yield* Effect.fork(request);
      yield* TestClock.adjust(`${SCOTTS_REQUEST_GAP_MS * 2} millis`);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(starts).toHaveLength(2);
  expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBe(SCOTTS_REQUEST_GAP_MS);
});

test("Scotts defers mid-crawl HTTP 403 with bounded cooldown and diagnostics while keeping cold-start 403 and other 4xx fail-closed", async () => {
  const modelUrl = SCOTTS_ORIGIN + "/used-parts/CHEVROLET/MALIBU";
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
    { preconnect: original.preconnect },
  );
  const deferred = await Effect.runPromise(
    Effect.either(fetchScottsPage(modelUrl, { deferHttp403: true })),
  );
  expect(calls).toBe(1);
  expect(blocked.body?.locked).toBe(false);
  expect(Either.isLeft(deferred)).toBe(true);
  if (Either.isLeft(deferred)) {
    expect(deferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    if (deferred.left instanceof ProviderNotReadyDeferred) {
      expect(ProviderChunkClock.cooldownOf(deferred.left)).toEqual({
        ...SCOTTS_MID_CRAWL_403_COOLDOWN,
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

  // Cold-start 403 stays fatal with diagnostics.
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
    { preconnect: original.preconnect },
  );
  const cold = await Effect.runPromise(
    Effect.either(fetchScottsPage(SCOTTS_ROOT)),
  );
  expect(coldCalls).toBe(1);
  expect(coldBlocked.body?.locked).toBe(false);
  expect(Either.isLeft(cold)).toBe(true);
  if (Either.isLeft(cold)) {
    expect(cold.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
    expect(cold.left.message).toContain("received 403");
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
      { preconnect: original.preconnect },
    );
    const result = await Effect.runPromise(
      Effect.either(fetchScottsPage(modelUrl, { deferHttp403: true })),
    );
    expect(statusCalls).toBe(1);
    expect(response.body?.locked).toBe(false);
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
      expect(result.left.message).toContain(`received ${status}`);
      expect(result.left.message).toContain("server=nginx/1.28.3 (Ubuntu)");
      expect(result.left.message).toContain('snippet="not found"');
    }
  }
});
