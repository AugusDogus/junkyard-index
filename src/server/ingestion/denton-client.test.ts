import { afterEach, expect, test } from "bun:test";
import { Clock, Effect, Either, Fiber, TestClock, TestContext } from "effect";
import {
  DENTON_MAX_BODY_BYTES,
  DENTON_MID_CRAWL_403_COOLDOWN,
  DENTON_REQUEST_GAP_MS,
  dentonRequestGate,
  readDentonPage,
} from "./denton-client";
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
const url = "https://dentonauto.com/used-parts/ACURA";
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
test("Denton one physical GET returns the literal native 301 without following it", async () => {
  const calls: { url: string; options?: RequestInit }[] = [];
  stub(async (url, options) => {
    calls.push({ url, options });
    return new Response("", {
      status: 301,
      headers: { location: url + "/", "content-type": "text/html" },
    });
  });
  expect(await Effect.runPromise(readDentonPage(url))).toEqual({
    kind: "redirect",
    url,
    target: url + "/",
    body: "",
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.options?.redirect).toBe("manual");
  expect(calls[0]?.options?.signal?.aborted).toBe(true);
});
test("Denton refuses foreign/detail destinations, denied/challenge/status boundaries, partial bytes and unknown outcomes without retry", async () => {
  let calls = 0;
  stub(async () => {
    calls++;
    return new Response("unused");
  });
  for (const target of [
    "https://foreign.test/used-parts/ACURA",
    url + "?page=2",
    url + "/MDX/AD4656/2017",
    "https://dentonauto.com/wp-json/",
  ])
    expect(
      (await Effect.runPromise(Effect.either(readDentonPage(target))))._tag,
    ).toBe("Left");
  expect(calls).toBe(0);
  for (const response of [
    new Response("redirect", {
      status: 301,
      headers: { location: "https://foreign.test/" },
    }),
    new Response("challenge", { status: 403 }),
    new Response("unavailable", { status: 503 }),
    new Response("partial", { status: 206 }),
    new Response("{}", { headers: { "content-type": "application/json" } }),
    new Response("partial", {
      headers: {
        "content-type": "text/html",
        "content-range": "bytes 0-6/100",
      },
    }),
    new Response("short", {
      headers: { "content-type": "text/html", "content-length": "100" },
    }),
    new Response("x".repeat(DENTON_MAX_BODY_BYTES + 1), {
      headers: { "content-type": "text/html" },
    }),
  ]) {
    calls = 0;
    stub(async () => {
      calls++;
      return response;
    });
    expect(
      (await Effect.runPromise(Effect.either(readDentonPage(url))))._tag,
    ).toBe("Left");
    expect(calls).toBe(1);
    expect(response.body?.locked).toBe(false);
  }
  calls = 0;
  stub(async () => {
    calls++;
    throw new Error("original-call outcome unknown");
  });
  const unknown = await Effect.runPromise(Effect.either(readDentonPage(url)));
  expect(unknown).toMatchObject({
    _tag: "Left",
    left: { message: expect.stringContaining("original-call outcome unknown") },
  });
  expect(calls).toBe(1);
});
test("Denton combined body deadline aborts and releases a stalled stream", async () => {
  let canceled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    }),
    { headers: { "content-type": "text/html" } },
  );
  stub(async () => response);
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(readDentonPage(url));
      yield* TestClock.adjust("20 seconds");
      return yield* Effect.either(Fiber.join(fiber));
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result._tag).toBe("Left");
  expect(canceled).toBe(true);
  expect(response.body?.locked).toBe(false);
});
test("Denton shared gate serializes chunks with 3500ms padding, including failures", async () => {
  const starts: number[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const request = dentonRequestGate(
        Effect.gen(function* () {
          starts.push(yield* Clock.currentTimeMillis);
          return yield* Effect.fail("failed");
        }),
      ).pipe(Effect.either);
      const first = yield* Effect.fork(request),
        second = yield* Effect.fork(request);
      yield* TestClock.adjust(`${DENTON_REQUEST_GAP_MS * 2} millis`);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(starts).toHaveLength(2);
  expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBe(DENTON_REQUEST_GAP_MS);
});

test("Denton HTTP 403 fails closed on default calls with refusal header and snippet diagnostics", async () => {
  let calls = 0;
  const response = new Response(
    "<html><head><style>body{color:red}</style></head><body><h1>403 Forbidden</h1><p>Access temporarily denied</p></body></html>",
    {
      status: 403,
      headers: {
        "content-type": "text/html",
        server: "cloudflare",
        "cf-ray": "a6c6ce586c6ebf81-ATL",
        "cf-mitigated": "challenge",
        "cache-provider": "CLOUDWAYS-CACHE-DE",
        "x-amzn-errortype": "AccessDeniedException",
      },
    },
  );
  stub(async () => {
    calls++;
    return response;
  });
  const result = await Effect.runPromise(Effect.either(readDentonPage(url)));
  expect(calls).toBe(1);
  expect(response.body?.locked).toBe(false);
  expect(Either.isLeft(result)).toBe(true);
  if (Either.isLeft(result)) {
    expect(result.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
    expect(result.left.message).toContain("received HTTP 403");
    expect(result.left.message).toContain("server=cloudflare");
    expect(result.left.message).toContain("cf-ray=a6c6ce586c6ebf81-ATL");
    expect(result.left.message).toContain("cf-mitigated=challenge");
    expect(result.left.message).toContain("cache-provider=CLOUDWAYS-CACHE-DE");
    expect(result.left.message).toContain(
      "x-amzn-errortype=AccessDeniedException",
    );
    expect(result.left.message).toContain("403 Forbidden");
    expect(result.left.message).not.toContain("color:red");
  }
});

test("Denton mid-crawl HTTP 403 defers with ProviderNotReadyDeferred, 10-minute cooldown, and refusal diagnostics", async () => {
  const modelUrl = "https://dentonauto.com/used-parts/MITSUBISHI/DIAMANTE/";
  let calls = 0;
  const response = new Response("<h1>403 Forbidden</h1><p>Rate limit hit</p>", {
    status: 403,
    headers: {
      "content-type": "text/html",
      server: "cloudflare",
      "cf-ray": "abc123-DFW",
      "cf-mitigated": "challenge",
      "cache-provider": "CLOUDWAYS-CACHE-DE",
    },
  });
  stub(async () => {
    calls++;
    return response;
  });
  const result = await Effect.runPromise(
    Effect.either(readDentonPage(modelUrl, { deferHttp403: true })),
  );
  expect(calls).toBe(1);
  expect(response.body?.locked).toBe(false);
  expect(Either.isLeft(result)).toBe(true);
  if (Either.isLeft(result)) {
    expect(result.left).toBeInstanceOf(ProviderNotReadyDeferred);
    if (!(result.left instanceof ProviderNotReadyDeferred)) return;
    expect(ProviderChunkClock.cooldownOf(result.left)).toEqual({
      ...DENTON_MID_CRAWL_403_COOLDOWN,
      retryAfterMs: 0,
    });
    expect(result.left.message).toContain(modelUrl);
    expect(result.left.message).toContain("server=cloudflare");
    expect(result.left.message).toContain("cf-ray=abc123-DFW");
    expect(result.left.message).toContain("cf-mitigated=challenge");
    expect(result.left.message).toContain("cache-provider=CLOUDWAYS-CACHE-DE");
    expect(result.left.message).toContain("403 Forbidden");
  }
});

test.each(SHARED_REFUSALS)(
  "Denton $label defers through the shared refusal path instead of wrapping into DentonError",
  async (refusal) => {
    const { deferral, requests, released } = await deferralForRefusal(
      readDentonPage(url),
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

test("a Denton page that does not answer in 20 s defers through the shared timeout path", async () => {
  const { deferral, requests, aborted } = await deferralForTimeout(
    readDentonPage(url),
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
