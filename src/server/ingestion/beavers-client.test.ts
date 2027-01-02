import { afterEach, expect, test } from "bun:test";
import { Clock, Effect, Either, Fiber, TestClock, TestContext } from "effect";
import {
  BEAVERS_MAX_RESPONSE_BYTES,
  BEAVERS_REQUEST_ATTEMPTS,
  BEAVERS_TRANSIENT_COOLDOWN,
  BeaversProviderError,
  beaversRequestGate,
  fetchBeaversPage,
} from "./beavers-client";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import { BEAVERS_CATALOG, beaversDetailUrl } from "./beavers-yard-metadata";
import { beaversTestRecord } from "./beavers-test-fixtures";

function onTestClock<A, E>(
  effect: Effect.Effect<A, E>,
  tick: (ms: number) => void = () => undefined,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(Effect.either(effect));
      while (fiber.unsafePoll() === null) {
        yield* Effect.promise(
          () => new Promise<void>((resolve) => setImmediate(resolve)),
        );
        tick((yield* Clock.currentTimeMillis) + 1000);
        yield* TestClock.adjust("1 second");
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
}

const originalFetch = globalThis.fetch;
const direct = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
function stub(run: (url: string, options?: RequestInit) => Promise<Response>) {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, options?: RequestInit) =>
      run(input instanceof Request ? input.url : String(input), options),
    { preconnect: originalFetch.preconnect },
  );
}
test("client follows only the actual matching native 302 in a separate manual GET", async () => {
  const route = beaversTestRecord(0).row.url;
  const requests: string[] = [];
  stub(async (url, options) => {
    requests.push(url);
    expect(options?.redirect).toBe("manual");
    expect(options?.method).toBe("GET");
    return new Response("redirect", {
      status: 302,
      headers: {
        "content-type": "text/html",
        location: new URL(beaversDetailUrl(route)).pathname,
      },
    });
  });
  expect(await Effect.runPromise(fetchBeaversPage(route, direct))).toEqual({
    kind: "redirect",
    url: beaversDetailUrl(route),
  });
  expect(requests).toEqual([route]);
});
test("unsupported destinations do not request; foreign and malformed redirects fail once", async () => {
  let calls = 0;
  stub(async () => {
    calls++;
    return new Response("unused");
  });
  for (const url of [
    "https://foreign.example/",
    BEAVERS_CATALOG + "?page=0",
    beaversTestRecord(0).url.replace("/503/", "/504/"),
    BEAVERS_CATALOG + "#fragment",
  ])
    expect(
      (await Effect.runPromise(Effect.either(fetchBeaversPage(url, direct))))
        ._tag,
    ).toBe("Left");
  expect(calls).toBe(0);
  for (const location of [
    "https://foreign.example/VehiclePartSearch/503/10000000",
    "/VehiclePartSearch/503/10000001",
    "http://[",
  ]) {
    calls = 0;
    stub(async () => {
      calls++;
      return new Response("redirect", {
        status: 302,
        headers: { "content-type": "text/html", location },
      });
    });
    await expect(
      Effect.runPromise(fetchBeaversPage(beaversTestRecord(0).row.url, direct)),
    ).rejects.toThrow("tenant 503");
    expect(calls).toBe(1);
  }
});
test("denials, challenges, partial bodies, MIME drift and oversize fail without retry", async () => {
  for (const response of [
    new Response("Access Denied", {
      status: 403,
      headers: { "content-type": "text/html" },
    }),
    new Response("challenge", {
      status: 429,
      headers: { "content-type": "text/html", "retry-after": "1" },
    }),
    new Response("partial", {
      status: 206,
      headers: { "content-type": "text/html" },
    }),
    new Response("{}", { headers: { "content-type": "application/json" } }),
    new Response("partial", {
      headers: {
        "content-type": "text/html",
        "content-range": "bytes 0-7/100",
      },
    }),
    new Response("short", {
      headers: { "content-type": "text/html", "content-length": "100" },
    }),
    new Response("x".repeat(BEAVERS_MAX_RESPONSE_BYTES + 1), {
      headers: { "content-type": "text/html" },
    }),
  ]) {
    let calls = 0;
    stub(async () => {
      calls++;
      return response;
    });
    await expect(
      Effect.runPromise(fetchBeaversPage(BEAVERS_CATALOG, direct)),
    ).rejects.toThrow("Previous inventory");
    expect(calls).toBe(1);
    expect(response.body?.locked).toBe(false);
  }
});
test("wrong resolved origins and unknown network failures stop without retry", async () => {
  for (const network of [false, true]) {
    let calls = 0;
    stub(async () => {
      calls++;
      if (network) throw new TypeError("Connection interrupted");
      const response = new Response("html", {
        headers: { "content-type": "text/html" },
      });
      Object.defineProperty(response, "url", {
        value: "https://foreign.example/",
      });
      return response;
    });
    await expect(
      Effect.runPromise(fetchBeaversPage(BEAVERS_CATALOG, direct)),
    ).rejects.toThrow("Previous inventory");
    expect(calls).toBe(1);
  }
});
test("combined request/body deadline cancels each stalled reader across bounded retries and releases its lock", async () => {
  let canceled = 0;
  const responses: Response[] = [];
  stub(async () => {
    const response = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          canceled++;
        },
      }),
      { headers: { "content-type": "text/html" } },
    );
    responses.push(response);
    return response;
  });
  const result = await onTestClock(fetchBeaversPage(BEAVERS_CATALOG, direct));
  expect(result._tag).toBe("Left");
  expect(responses).toHaveLength(BEAVERS_REQUEST_ATTEMPTS);
  expect(canceled).toBe(BEAVERS_REQUEST_ATTEMPTS);
  expect(responses.every((response) => response.body?.locked === false)).toBe(
    true,
  );
});
test("transient socket, timeout and 502/503/504 errors retry with bounded backoff and accept recovery", async () => {
  const transientCauses: (() => Promise<Response>)[] = [
    async () => {
      throw Object.assign(
        new Error("ECONNRESET: The socket connection was closed unexpectedly."),
        { code: "ECONNRESET" },
      );
    },
    async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    },
    async () => {
      throw Object.assign(new Error("connect ETIMEDOUT"), {
        code: "ETIMEDOUT",
      });
    },
    async () => new Response("bad gateway", { status: 502 }),
    async () => new Response("unavailable", { status: 503 }),
    async () => new Response("gateway timeout", { status: 504 }),
  ];
  for (const failOnce of transientCauses) {
    const sent: number[] = [];
    let now = 0;
    stub(async () => {
      const index = sent.length;
      sent.push(now);
      if (index < 2) return failOnce();
      return new Response("<html><body>recovered</body></html>", {
        headers: { "content-type": "text/html" },
      });
    });
    const result = await onTestClock(
      fetchBeaversPage(BEAVERS_CATALOG, direct, { deferTransient: true }),
      (ms) => {
        now = ms;
      },
    );
    expect(result).toEqual(
      Either.right({
        kind: "html",
        body: "<html><body>recovered</body></html>",
      }),
    );
    expect(sent).toEqual([0, 2_000, 6_000]);
  }
});
test("exhausted transient retries defer with bounded cooldown when enabled while non-transient errors stay fail-closed", async () => {
  let calls = 0;
  stub(async () => {
    calls++;
    throw new Error(
      "ECONNRESET: The socket connection was closed unexpectedly.",
    );
  });
  const deferred = await onTestClock(
    fetchBeaversPage(BEAVERS_CATALOG, direct, { deferTransient: true }),
  );
  expect(calls).toBe(BEAVERS_REQUEST_ATTEMPTS);
  expect(Either.isLeft(deferred)).toBe(true);
  if (Either.isLeft(deferred)) {
    expect(deferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    if (deferred.left instanceof ProviderNotReadyDeferred) {
      expect(ProviderChunkClock.cooldownOf(deferred.left)).toEqual({
        ...BEAVERS_TRANSIENT_COOLDOWN,
        retryAfterMs: 0,
      });
    }
    expect(deferred.left.message).toContain("ECONNRESET");
  }

  // Non-transient HTTP 403 stays fail-closed without retry even when deferTransient is enabled.
  let forbiddenCalls = 0;
  stub(async () => {
    forbiddenCalls++;
    return new Response("forbidden", {
      status: 403,
      headers: { "content-type": "text/html" },
    });
  });
  const forbidden = await onTestClock(
    fetchBeaversPage(BEAVERS_CATALOG, direct, { deferTransient: true }),
  );
  expect(forbiddenCalls).toBe(1);
  expect(Either.isLeft(forbidden)).toBe(true);
  if (Either.isLeft(forbidden)) {
    expect(forbidden.left).toBeInstanceOf(BeaversProviderError);
  }
});
test("Beaver's sends no retry attempt that would outlast the chunk's work allowance", async () => {
  let calls = 0;
  stub(async () => {
    calls++;
    return new Response("<html><body>late</body></html>", {
      headers: { "content-type": "text/html" },
    });
  });
  const result = await onTestClock(
    Effect.sleep("155 seconds").pipe(
      Effect.andThen(
        fetchBeaversPage(BEAVERS_CATALOG, direct, { deferTransient: true }),
      ),
      ProviderChunkClock.deadline({
        duration: "3 minutes",
        onTimeout: () => new Error("work deadline"),
      }),
    ),
  );
  expect(Either.isLeft(result) && result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(calls).toBe(0);
});
test("native request gate serializes callers with a 1.6 second gap", async () => {
  const starts: number[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const request = beaversRequestGate(
        Effect.gen(function* () {
          starts.push(yield* Clock.currentTimeMillis);
        }),
      );
      const first = yield* Effect.fork(request);
      const second = yield* Effect.fork(request);
      yield* TestClock.adjust("3200 millis");
      yield* Fiber.join(first);
      yield* Fiber.join(second);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(starts).toHaveLength(2);
  expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBe(1600);
});

test.each([500, 522])(
  "HTTP %i is sent once more and recovery is accepted",
  async (status) => {
    let calls = 0;
    stub(async () => {
      calls++;
      return calls === 1
        ? new Response("unavailable", { status })
        : new Response("<html></html>", {
            headers: { "content-type": "text/html" },
          });
    });
    const result = await onTestClock(fetchBeaversPage(BEAVERS_CATALOG, direct));
    expect(Either.isRight(result)).toBe(true);
    expect(calls).toBe(2);
  },
);

test("a persistent HTTP 522 stops after one resend and defers", async () => {
  let calls = 0;
  stub(async () => {
    calls++;
    return new Response("unavailable", { status: 522 });
  });
  const result = await onTestClock(
    fetchBeaversPage(BEAVERS_CATALOG, direct, { deferTransient: true }),
  );
  expect(Either.isLeft(result) && result.left).toBeInstanceOf(
    ProviderNotReadyDeferred,
  );
  expect(calls).toBe(2);
});
