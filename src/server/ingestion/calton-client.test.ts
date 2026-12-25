import { afterEach, expect, test } from "bun:test";
import { Clock, Effect, Either, Fiber, TestClock, TestContext } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import {
  CALTON_MAX_BODY_BYTES,
  CALTON_MID_CRAWL_403_COOLDOWN,
  CALTON_REQUEST_GAP_MS,
  CALTON_REQUEST_RETRY,
  caltonRequestGate,
  readCaltonPage,
} from "./calton-client";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import {
  crawlTraffic,
  crawlYardForOrigin,
  CrawlTraffic,
} from "./crawl-traffic";
import { ProviderFailure } from "./provider-failure";
import {
  deferralForBodyStall,
  deferralForRefusal,
  deferralForTimeout,
  SHARED_REFUSALS,
} from "./provider-refusal-test-support";
import {
  SHARED_LANE_DEFERRAL_COOLDOWN,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";

const originalFetch = globalThis.fetch;
const url = "https://caltonautoparts.com/parts/CHEVROLET/CHEVROLET_PASS.";
afterEach(() => {
  globalThis.fetch = originalFetch;
});
function stub(run: (url: string, options?: RequestInit) => Promise<Response>) {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, options?: RequestInit) =>
      run(input instanceof Request ? input.url : String(input), options),
    { preconnect: originalFetch.preconnect },
  );
}
// A read must be one complete HTML document (the shared document grammar).
const saved = "<html><body>saved</body></html>";
test("Calton preserves the exact literal dot control and owns one bounded manual GET", async () => {
  const calls: {
    url: string;
    options?: RequestInit;
    response: Response;
    yard: string | undefined;
  }[] = [];
  stub(async (url, options) => {
    const response = new Response(saved, {
      headers: {
        "content-type": "text/html",
        "content-length": String(saved.length),
      },
    });
    const yard = crawlYardForOrigin(new URL(url).origin);
    calls.push({ url, options, response, yard });
    return response;
  });
  const traffic = new CrawlTraffic();
  const body = await crawlTraffic.run(traffic, () =>
    Effect.runPromise(readCaltonPage(url)),
  );
  expect(body).toBe(saved);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(url);
  expect(calls[0]?.yard).toBe("elkridge");
  expect(calls[0]?.options?.redirect).toBe("manual");
  expect(
    BrowserProfiles.isValidUserAgent(
      new Headers(calls[0]?.options?.headers).get("user-agent"),
    ),
  ).toBe(true);
  expect(new Headers(calls[0]?.options?.headers).get("accept")).toContain(
    "text/html",
  );
  // The lifetime ends with the body read: its reader is released.
  expect(calls[0]?.options?.signal).toBeInstanceOf(AbortSignal);
  expect(calls[0]?.response.bodyUsed).toBe(true);
  expect(calls[0]?.response.body?.locked).toBe(false);
});
test("Calton rejects unsupported URLs, response boundaries and incomplete bytes without retry", async () => {
  let calls = 0;
  stub(async () => {
    calls++;
    return new Response("unused");
  });
  for (const target of [
    "https://foreign.example/parts/ACURA",
    url + "?page=2",
    "https://caltonautoparts.com/parts/ACURA/TLX/L11007/2017",
    "https://caltonautoparts.com/inventory/",
  ])
    expect(
      (await Effect.runPromise(Effect.either(readCaltonPage(target))))._tag,
    ).toBe("Left");
  expect(calls).toBe(0);
  for (const response of [
    new Response("redirect", { status: 301 }),
    new Response("partial", { status: 206 }),
    new Response("{}", { headers: { "content-type": "application/json" } }),
    new Response("short", {
      headers: { "content-type": "text/html", "content-length": "100" },
    }),
    new Response("x".repeat(CALTON_MAX_BODY_BYTES + 1), {
      headers: { "content-type": "text/html" },
    }),
  ]) {
    calls = 0;
    stub(async () => {
      calls++;
      return response;
    });
    expect(
      (await Effect.runPromise(Effect.either(readCaltonPage(url))))._tag,
    ).toBe("Left");
    expect(calls).toBe(1);
    expect(response.body?.locked).toBe(false);
  }
});
test("Calton interruption aborts a stalled body and releases its reader", async () => {
  let canceled = false,
    calls = 0;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    }),
    { headers: { "content-type": "text/html" } },
  );
  stub(async () => {
    calls++;
    return response;
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(readCaltonPage(url));
      yield* TestClock.adjust("30 seconds");
      return yield* Effect.either(Fiber.join(fiber));
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result._tag).toBe("Left");
  expect(calls).toBe(1);
  expect(canceled).toBe(true);
  expect(response.body?.locked).toBe(false);
});
test("Calton shared request gate serializes callers with a 3.5-second gap", async () => {
  const starts: number[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const request = caltonRequestGate(
        Effect.gen(function* () {
          starts.push(yield* Clock.currentTimeMillis);
        }),
      );
      const first = yield* Effect.fork(request);
      const second = yield* Effect.fork(request);
      yield* TestClock.adjust(`${CALTON_REQUEST_GAP_MS * 2} millis`);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(starts).toHaveLength(2);
  expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBe(CALTON_REQUEST_GAP_MS);
});
test("Calton defers mid-crawl HTTP 403 with bounded cooldown and diagnostics while keeping cold-start 403 and other 4xx fail-closed", async () => {
  const diagnosticHeaders = {
    server: "nginx/1.28.3 (Ubuntu)",
    "cf-ray": "91234abcd-IAD",
    "wpo-cache-status": "not cached",
    "x-urg-storage": "LOCAL-GP3",
  };
  let calls = 0;
  const blocked = new Response(
    "<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1><p>nginx</p></body></html>",
    { status: 403, headers: diagnosticHeaders },
  );
  stub(async () => {
    calls++;
    return blocked;
  });
  const deferred = await Effect.runPromise(
    Effect.either(readCaltonPage(url, { deferHttp403: true })),
  );
  expect(calls).toBe(1);
  expect(blocked.body?.locked).toBe(false);
  expect(Either.isLeft(deferred)).toBe(true);
  if (Either.isLeft(deferred)) {
    expect(deferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    expect(
      ProviderChunkClock.cooldownOf(deferred.left as ProviderNotReadyDeferred),
    ).toEqual({ ...CALTON_MID_CRAWL_403_COOLDOWN, retryAfterMs: 0 });
    expect(deferred.left.message).toContain("server=nginx/1.28.3 (Ubuntu)");
    expect(deferred.left.message).toContain("cf-ray=91234abcd-IAD");
    expect(deferred.left.message).toContain("wpo-cache-status=not cached");
    expect(deferred.left.message).toContain("x-urg-storage=LOCAL-GP3");
    expect(deferred.left.message).toContain("403 Forbidden");
  }

  // Cold-start 403 (default deferHttp403=false) stays fatal and includes diagnostics.
  let coldCalls = 0;
  const coldBlocked = new Response("Access Denied by WAF", {
    status: 403,
    headers: diagnosticHeaders,
  });
  stub(async () => {
    coldCalls++;
    return coldBlocked;
  });
  const cold = await Effect.runPromise(Effect.either(readCaltonPage(url)));
  expect(coldCalls).toBe(1);
  expect(coldBlocked.body?.locked).toBe(false);
  expect(Either.isLeft(cold)).toBe(true);
  if (Either.isLeft(cold)) {
    expect(cold.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
    expect(cold.left.message).toContain("received HTTP 403");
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
    stub(async () => {
      statusCalls++;
      return response;
    });
    const result = await Effect.runPromise(
      Effect.either(readCaltonPage(url, { deferHttp403: true })),
    );
    expect(statusCalls).toBe(1);
    expect(response.body?.locked).toBe(false);
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
      expect(result.left.message).toContain(`received HTTP ${status}`);
      expect(result.left.message).toContain("server=nginx/1.28.3 (Ubuntu)");
      expect(result.left.message).toContain('snippet="not found"');
    }
  }
});
// Dec 1: the URG AWS lane answered 503 from 07:33 to about 11:40 and Calton
// failed its attempts; Calton pages also time out at 20 s. These defer the
// chunk through the shared client with the shared-lane cooldown instead.
test.each(SHARED_REFUSALS)(
  "Calton $label defers through the shared refusal path",
  async (refusal) => {
    const { deferral, requests, released } = await deferralForRefusal(
      readCaltonPage(url),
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
test("Calton uses a 30 s timeout while keeping URG_LANE_REQUEST_RETRY at 20 s for other sources", async () => {
  expect(URG_LANE_REQUEST_RETRY.timeoutMs).toBe(20_000);
  expect(CALTON_REQUEST_RETRY.timeoutMs).toBe(30_000);

  // A page taking 25 s (> 20 s, < 30 s) MUST succeed for Calton.
  let resolveSlow: ((response: Response) => void) | null = null;
  stub(
    () =>
      new Promise<Response>((resolve) => {
        resolveSlow = resolve;
      }),
  );
  const slowResult = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(Effect.either(readCaltonPage(url)));
      yield* TestClock.adjust("25 seconds");
      yield* Effect.sync(() => {
        resolveSlow?.(
          new Response(saved, {
            headers: {
              "content-type": "text/html",
              "content-length": String(saved.length),
            },
          }),
        );
      });
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(Either.isRight(slowResult)).toBe(true);
  if (Either.isRight(slowResult)) expect(slowResult.right).toBe(saved);
});

test("a Calton page that does not answer in 30 s defers through the shared timeout path with deferral diagnostics", async () => {
  const { deferral, requests, aborted } = await deferralForTimeout(
    readCaltonPage(url),
    30_000,
  );
  expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("timed out");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    ...SHARED_LANE_DEFERRAL_COOLDOWN,
    retryAfterMs: 0,
  });
  expect(deferral && ProviderChunkClock.diagnosticOf(deferral)).toEqual({
    status: "timeout",
    retryAfter: null,
    elapsedMs: 30_000,
  });
  expect(requests).toBe(1);
  expect(aborted).toBe(true);
});
// The fetch's own timer also aborts the body, so it must not fire before the
// page deadline: a body that stalls past 30 s defers like a header timeout.
test("a Calton page whose body stalls past 30 s defers through the shared timeout path", async () => {
  const { deferral, error } = await deferralForBodyStall(
    readCaltonPage(url),
    "text/html",
  );
  expect(error).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("within 30 s (timed out)");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    ...SHARED_LANE_DEFERRAL_COOLDOWN,
    retryAfterMs: 0,
  });
});
