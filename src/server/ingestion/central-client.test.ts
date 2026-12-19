import { afterEach, expect, test } from "bun:test";
import { Clock, Effect, Either, Fiber, TestClock, TestContext } from "effect";
import {
  CENTRAL_MID_CRAWL_403_COOLDOWN,
  CENTRAL_REQUEST_GAP_MS,
  centralRequestGate,
  fetchCentralPage,
} from "./central-client";
import { CENTRAL_ORIGIN, CENTRAL_ROOT } from "./central-yard-metadata";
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

test("Central preserves the HTTP refusal when unread-body cleanup also fails", async () => {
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
    Effect.either(fetchCentralPage(CENTRAL_ROOT)),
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

test("Central interruption aborts transport and releases a stalled body reader before returning", async () => {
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
  const fiber = Effect.runFork(fetchCentralPage(CENTRAL_ROOT));
  await fetched;
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(signals[0]?.aborted).toBe(true);
  expect(cancelled).toBe(true);
  expect(stream.locked).toBe(false);
});

test("Central interruption aborts a pending header request without retry", async () => {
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
  const fiber = Effect.runFork(fetchCentralPage(CENTRAL_ROOT));
  await fetched;
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(cancelled).toBe(true);
  expect(requests).toBe(1);
});

test("Central cancels unread bodies when refusing redirect, partial or foreign MIME responses", async () => {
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
      Effect.runPromise(fetchCentralPage(CENTRAL_ROOT)),
    ).rejects.toThrow("Expected complete");
    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  }
});

test("Central cancels streaming bodies at the actual 2 MiB boundary without retry", async () => {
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
    Effect.runPromise(fetchCentralPage(CENTRAL_ROOT)),
  ).rejects.toThrow("exceeds 2 MiB");
  expect(requests).toBe(1);
  expect(cancelled).toBe(true);
  expect(pulls).toBeLessThan(6);
});

test("Central refuses redirects, partial bodies, foreign MIME and malformed UTF-8 without retry", async () => {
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
      Effect.runPromise(fetchCentralPage(CENTRAL_ROOT)),
    ).rejects.toThrow("prior inventory is preserved");
    expect(requests).toBe(1);
  }
});

test("Central does not fetch hidden inventory failures, donor details, images or foreign routes", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return new Response("unexpected");
    },
    { preconnect: original.preconnect },
  );
  for (const url of [
    "https://centralautoliq.com/inventory/",
    "https://centralautoliq.com/used-parts/ACURA/ILX/RR116/2020",
    "https://example.com/parts/",
    "https://centralautoliq.com/used-parts/ACURA?all=1",
  ])
    await expect(Effect.runPromise(fetchCentralPage(url))).rejects.toThrow(
      "outside the finite",
    );
  expect(requests).toBe(0);
});

// Dec 1: Central answered 500, 502 and 503 on the URG AWS lane and timed out
// at 20 s, failing four attempts. These now defer the chunk through the
// shared client with the shared-lane cooldown.
test.each(SHARED_REFUSALS)(
  "Central $label defers through the shared refusal path",
  async (refusal) => {
    const { deferral, requests, released } = await deferralForRefusal(
      fetchCentralPage(CENTRAL_ROOT),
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

test("a Central page that does not answer in 20 s defers through the shared timeout path", async () => {
  const { deferral, requests, aborted } = await deferralForTimeout(
    fetchCentralPage(CENTRAL_ROOT),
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

test("Central shared request gate serializes callers with a 3.5-second gap", async () => {
  const starts: number[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const request = centralRequestGate(
        Effect.gen(function* () {
          starts.push(yield* Clock.currentTimeMillis);
        }),
      );
      const first = yield* Effect.fork(request);
      const second = yield* Effect.fork(request);
      yield* TestClock.adjust(`${CENTRAL_REQUEST_GAP_MS * 2} millis`);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(starts).toHaveLength(2);
  expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBe(CENTRAL_REQUEST_GAP_MS);
});

test("Central defers mid-crawl HTTP 403 with bounded cooldown and diagnostics while keeping cold-start 403 and other 4xx fail-closed", async () => {
  const modelUrl = CENTRAL_ORIGIN + "/used-parts/NISSAN/PATHFINDER";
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
    Effect.either(fetchCentralPage(modelUrl, { deferHttp403: true })),
  );
  expect(calls).toBe(1);
  expect(blocked.body?.locked).toBe(false);
  expect(Either.isLeft(deferred)).toBe(true);
  if (Either.isLeft(deferred)) {
    expect(deferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    if (deferred.left instanceof ProviderNotReadyDeferred) {
      expect(ProviderChunkClock.cooldownOf(deferred.left)).toEqual({
        ...CENTRAL_MID_CRAWL_403_COOLDOWN,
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
    Effect.either(fetchCentralPage(CENTRAL_ROOT)),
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
      Effect.either(fetchCentralPage(modelUrl, { deferHttp403: true })),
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
