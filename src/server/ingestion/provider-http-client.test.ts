import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Fiber, Random, Schema, TestClock, TestContext } from "effect";
import { ProviderFailure } from "./provider-failure";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { URG_LANE_REQUEST_RETRY } from "./shared-provider-host";
import {
  fetchProviderBody,
  fetchProviderJson,
  fetchProviderResponse,
  fetchProviderText,
} from "./provider-http-client";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { deferralForBodyStall } from "./provider-refusal-test-support";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function respondWith(body: string): void {
  globalThis.fetch = Object.assign(
    async () => new Response(body, { status: 200 }),
    { preconnect: originalFetch.preconnect },
  );
}

function respondWithStatuses(
  statuses: readonly number[],
  retryAfter: string | null,
): () => number {
  let attempts = 0;
  globalThis.fetch = Object.assign(
    async () =>
      new Response(null, {
        status: statuses[attempts++] ?? 200,
        headers: retryAfter === null ? {} : { "Retry-After": retryAfter },
      }),
    { preconnect: originalFetch.preconnect },
  );
  return () => attempts;
}

const testTime = Date.UTC(2026, 10, 13, 12);

describe("provider HTTP retries", () => {
  test.each([
    { status: 429, retryAfter: "60", jitter: false },
    {
      status: 503,
      retryAfter: "Fri, 13 Nov 2026 12:01:00 GMT",
      jitter: false,
    },
    {
      status: 429,
      retryAfter: "Friday, 13-Nov-26 12:01:00 GMT",
      jitter: false,
    },
    { status: 429, retryAfter: "Fri Nov 13 12:01:00 2026", jitter: false },
    { status: 429, retryAfter: "60", jitter: true },
  ])("respects Retry-After and request hooks: %j", async (policy) => {
    const attempts = respondWithStatuses(
      [policy.status, 200],
      policy.retryAfter,
    );
    let gatedAttempts = 0;
    const responses: number[] = [];

    const response = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(testTime);
        const fiber = yield* Effect.fork(
          fetchProviderResponse({
            url: "https://provider.example/inventory",
            context: "Example inventory",
            retry: { retryLimit: 1, jitter: policy.jitter },
            requestGate: (request) =>
              Effect.sync(() => {
                gatedAttempts++;
              }).pipe(Effect.zipRight(request)),
            onResponse: (response) => {
              responses.push(response.status);
            },
          }),
        );
        yield* TestClock.adjust("59999 millis");
        expect(attempts()).toBe(1);
        expect(gatedAttempts).toBe(1);
        // A refusal is classified before onResponse sees it.
        expect(responses).toEqual([]);
        yield* TestClock.adjust("1 millis");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.withRandom(Random.fixed([0])),
        Effect.provide(TestContext.TestContext),
      ),
    );

    expect(response.status).toBe(200);
    expect(attempts()).toBe(2);
    expect(gatedAttempts).toBe(2);
    expect(responses).toEqual([200]);
  });

  test.each([
    null,
    "",
    "invalid",
    "-60",
    "1.5",
    "1e3",
    "Infinity",
    "NaN",
    "2027-11-13",
    "Fri, 13 Nov 2026 12:01:00 PST",
    "Fri, 99 Nov 2026 12:01:00 GMT",
    "Tue, 30 Feb 2027 12:01:00 GMT",
    "Fri, 13 Nov 2026 11:59:00 GMT",
    "0",
    "1",
  ])("preserves exponential backoff for Retry-After %j", async (retryAfter) => {
    const attempts = respondWithStatuses([429, 503, 200], retryAfter);

    const response = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(testTime);
        const fiber = yield* Effect.fork(
          fetchProviderResponse({
            url: "https://provider.example/inventory",
            context: "Example inventory",
            retry: { retryLimit: 2, jitter: false },
          }),
        );
        yield* TestClock.adjust("999 millis");
        expect(attempts()).toBe(1);
        yield* TestClock.adjust("1 millis");
        expect(attempts()).toBe(2);
        yield* TestClock.adjust("1999 millis");
        expect(attempts()).toBe(2);
        yield* TestClock.adjust("1 millis");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );

    expect(response.status).toBe(200);
    expect(attempts()).toBe(3);
  });

  test.each([0, 2])("retains the retry limit of %i", async (retryLimit) => {
    const attempts = respondWithStatuses([429, 429, 429], "2");
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          Effect.either(
            fetchProviderResponse({
              url: "https://provider.example/inventory",
              context: "Example inventory",
              retry: { retryLimit, jitter: false, deferStatuses: [] },
            }),
          ),
        );
        yield* TestClock.adjust("4 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );

    expect(attempts()).toBe(retryLimit + 1);
    expect(result._tag).toBe("Left");
    if (result._tag === "Left") {
      expect(result.left).toBeInstanceOf(ProviderFailure);
      expect(result.left).toMatchObject({
        fault: { kind: "rate-limited", status: 429, retryAfterMs: 2_000 },
      });
    }
  });

  test("does not retry HTTP 403 with Retry-After", async () => {
    const attempts = respondWithStatuses([403], "60");
    const response = await Effect.runPromise(
      fetchProviderResponse({
        url: "https://provider.example/inventory",
        context: "Example inventory",
      }),
    );

    expect(response.status).toBe(403);
    expect(attempts()).toBe(1);
  });

  test.each([
    {
      retryAfter: "Wednesday, 13-Nov-75 12:01:00 GMT",
      retryAt: Date.UTC(2075, 10, 13, 12, 1),
    },
    {
      retryAfter: "Friday, 13-Nov-76 12:01:00 GMT",
      retryAt: Date.UTC(1976, 10, 13, 12, 1),
    },
  ])("interprets RFC850 years relative to the clock: %j", async (example) => {
    respondWithStatuses([429], example.retryAfter);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(testTime);
        return yield* Effect.either(
          fetchProviderResponse({
            url: "https://provider.example/inventory",
            context: "Example inventory",
            retry: { retryLimit: 0, deferStatuses: [] },
          }),
        );
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(result._tag).toBe("Left");
    if (result._tag === "Left") {
      expect(result.left).toMatchObject({
        // A recorded wait is capped at a day.
        fault: {
          retryAfterMs: Math.min(
            Math.max(0, example.retryAt - testTime),
            86_400_000,
          ),
        },
      });
    }
  });

  test.each([
    { description: "finite", retryAfter: "2592000", retryAfterMs: 86_400_000 },
    {
      description: "overflowing",
      retryAfter: "9".repeat(400),
      retryAfterMs: 86_400_000,
    },
    {
      description: "just over a minute",
      retryAfter: "61",
      retryAfterMs: 61_000,
    },
  ])(
    "a $description Retry-After fails at once instead of waiting in the step",
    async ({ retryAfter, retryAfterMs }) => {
      const attempts = respondWithStatuses([429, 200], retryAfter);
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.either(
              fetchProviderResponse({
                url: "https://provider.example/inventory",
                context: "Example inventory",
                retry: { retryLimit: 1, deferStatuses: [] },
              }),
            ),
          );
          yield* TestClock.adjust("1 millis");
          // Only the attempt's own 30 s timer: no Retry-After wait.
          expect([...(yield* TestClock.sleeps())]).toEqual([30_000]);
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(attempts()).toBe(1);
      expect(result._tag).toBe("Left");
      if (result._tag === "Left") {
        expect(result.left).toBeInstanceOf(ProviderFailure);
        expect(result.left).toMatchObject({
          fault: { kind: "rate-limited", retryAfterMs },
        });
      }
    },
  );

  test("keeps jitter on ordinary backoff", async () => {
    const attempts = respondWithStatuses([429, 200], null);
    const response = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          fetchProviderResponse({
            url: "https://provider.example/inventory",
            context: "Example inventory",
            retry: { retryLimit: 1 },
          }),
        );
        // Effect's minimum jitter multiplier is 0.8 when Random.next is zero.
        yield* TestClock.adjust("799 millis");
        expect(attempts()).toBe(1);
        yield* TestClock.adjust("1 millis");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.withRandom(Random.fixed([0])),
        Effect.provide(TestContext.TestContext),
      ),
    );
    expect(response.status).toBe(200);
    expect(attempts()).toBe(2);
  });
});

describe("provider HTTP transient origin errors", () => {
  test.each([500, 522])("retries HTTP %i within the budget", async (status) => {
    const attempts = respondWithStatuses([status, 200], null);
    const response = await Effect.runPromise(
      fetchProviderResponse({
        url: "https://provider.example/inventory",
        context: "Example inventory",
        retry: { retryBaseDelayMs: 1, jitter: false },
      }),
    );
    expect(response.status).toBe(200);
    expect(attempts()).toBe(2);
  });

  test.each([500, 522])(
    "sends a persistent HTTP %i only twice under a long retry budget",
    async (status) => {
      const attempts = respondWithStatuses(Array(6).fill(status), null);
      const request = fetchProviderResponse({
        url: "https://provider.example/inventory",
        context: "Example inventory",
        retry: { retryLimit: 5, retryBaseDelayMs: 1, jitter: false },
      });
      await Effect.runPromise(Effect.either(request));
      expect(attempts()).toBe(2);
      // A later run of the same request gets its own resend.
      await Effect.runPromise(Effect.either(request));
      expect(attempts()).toBe(4);
    },
  );

  test("fails once the retry budget is spent", async () => {
    const attempts = respondWithStatuses([522, 522, 522], null);
    const result = await Effect.runPromise(
      Effect.either(
        fetchProviderResponse({
          url: "https://provider.example/inventory",
          context: "Example inventory",
          retry: { retryLimit: 1, retryBaseDelayMs: 1, jitter: false },
        }),
      ),
    );
    expect(result._tag).toBe("Left");
    expect(attempts()).toBe(2);
  });
});

describe("provider HTTP refusals", () => {
  test.each([
    { status: 429, kind: "rate-limited" },
    { status: 500, kind: "origin-unavailable" },
    { status: 503, kind: "origin-unavailable" },
  ])(
    "HTTP $status is a typed $kind failure even when onResponse rejects non-200",
    async ({ status, kind }) => {
      let cancelled = false;
      globalThis.fetch = Object.assign(
        async () => {
          return new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
            { status, headers: { "Retry-After": "7" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      const result = await Effect.runPromise(
        Effect.either(
          fetchProviderResponse({
            url: "https://provider.example/inventory",
            context: "Example inventory",
            retry: { retryLimit: 0, deferStatuses: [] },
            onResponse: (response) => {
              if (response.status !== 200)
                throw new Error(
                  `Expected HTTP 200, received ${response.status}`,
                );
            },
          }),
        ),
      );
      expect(result._tag).toBe("Left");
      if (result._tag === "Left") {
        expect(result.left).toBeInstanceOf(ProviderFailure);
        expect(result.left).toMatchObject({
          context: "Example inventory",
          fault: { kind, status, retryAfterMs: 7_000 },
        });
      }
      expect(cancelled).toBe(true);
    },
  );

  test("a refusal without Retry-After records no wait", async () => {
    respondWithStatuses([429], null);
    const result = await Effect.runPromise(
      Effect.either(
        fetchProviderResponse({
          url: "https://provider.example/inventory",
          context: "Example inventory",
          retry: { retryLimit: 0, deferStatuses: [] },
        }),
      ),
    );
    expect(result._tag).toBe("Left");
    if (result._tag === "Left")
      expect(result.left).toMatchObject({
        fault: { kind: "rate-limited", retryAfterMs: null },
      });
  });

  test("onRefusal observes every refusal, including ones retried in place", async () => {
    respondWithStatuses([429, 503, 200], "0");
    const refusals: string[] = [];
    const response = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          fetchProviderResponse({
            url: "https://provider.example/inventory",
            context: "Example inventory",
            retry: { retryLimit: 2, jitter: false },
            onRefusal: (failure) => {
              refusals.push(failure.kind);
            },
          }),
        );
        yield* TestClock.adjust("3 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(response.status).toBe(200);
    expect(refusals).toEqual(["rate-limited", "origin-unavailable"]);
  });

  test("interrupting the request aborts its fetch", async () => {
    const seen: { signal: AbortSignal | null } = { signal: null };
    globalThis.fetch = Object.assign(
      (_input: string | URL | Request, init?: RequestInit) => {
        seen.signal = init?.signal ?? null;
        return new Promise<Response>(() => {});
      },
      { preconnect: originalFetch.preconnect },
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          fetchProviderResponse({
            url: "https://provider.example/inventory",
            context: "Example inventory",
            retry: { retryLimit: 0 },
          }),
        );
        yield* Effect.yieldNow();
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(seen.signal).not.toBeNull();
    expect(seen.signal?.aborted).toBe(true);
  });

  test("interrupting a request whose headers already arrived releases its unread body", async () => {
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
      async () => {
        announce();
        return new Response(stream);
      },
      { preconnect: originalFetch.preconnect },
    );
    const fiber = Effect.runFork(
      fetchProviderResponse({
        url: "https://provider.example/inventory",
        context: "Example inventory",
        retry: { retryLimit: 0 },
      }),
    );
    await fetched;
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(cancelled).toBe(true);
  });
});

describe("provider HTTP refusal deferrals", () => {
  const request = (
    retry: Parameters<typeof fetchProviderResponse>[0]["retry"],
  ) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.either(
          fetchProviderResponse({
            url: "https://provider.example/inventory",
            context: "Example inventory",
            retry,
          }),
        ),
      );
      yield* TestClock.adjust("10 minutes");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext), Effect.runPromise);

  test("a 429 that outlasts its in-place retries defers the chunk with the default cooldown", async () => {
    const attempts = respondWithStatuses([429, 429, 429], null);
    const result = await request({ retryLimit: 2, jitter: false });
    expect(attempts()).toBe(3);
    expect(result._tag).toBe("Left");
    if (result._tag !== "Left") return;
    expect(result.left).toBeInstanceOf(ProviderRefusedDeferred);
    expect(ProviderChunkClock.deferralOf(result.left) === result.left).toBe(
      true,
    );
    if (result.left instanceof ProviderRefusedDeferred)
      expect(ProviderChunkClock.cooldownOf(result.left)).toEqual({
        delayMs: 5 * 60_000,
        doubling: true,
        limitMs: 60 * 60_000,
        retryAfterMs: 0,
      });
  });

  test("a Retry-After longer than the in-place wait defers at once and waits at least that long", async () => {
    const attempts = respondWithStatuses([429, 200], "7200");
    const result = await request({ retryLimit: 2 });
    expect(attempts()).toBe(1);
    expect(result._tag).toBe("Left");
    if (
      result._tag === "Left" &&
      result.left instanceof ProviderRefusedDeferred
    )
      expect(ProviderChunkClock.cooldownOf(result.left)).toEqual({
        delayMs: 5 * 60_000,
        doubling: true,
        limitMs: 60 * 60_000,
        retryAfterMs: 2 * 60 * 60_000,
      });
    else throw new Error("Expected a refusal deferral");
  });

  test("a retryable 5xx whose Retry-After is longer than the in-place wait defers instead of failing", async () => {
    const attempts = respondWithStatuses([503, 200], "120");
    const result = await request({ retryLimit: 2 });
    expect(attempts()).toBe(1);
    expect(result._tag === "Left" && result.left).toBeInstanceOf(
      ProviderRefusedDeferred,
    );
    respondWithStatuses([503], "120");
    const notRetryable = await request({
      retryLimit: 2,
      retryableStatusCodes: [429],
    });
    expect(notRetryable._tag === "Left" && notRetryable.left).toBeInstanceOf(
      ProviderFailure,
    );
  });

  test("a caller's deferStatuses and cooldown decide which refusals defer", async () => {
    respondWithStatuses([503], null);
    const deferred = await request({
      retryLimit: 0,
      deferStatuses: [503],
      cooldown: { delayMs: 60_000, doubling: false, limitMs: 45 * 60_000 },
    });
    expect(deferred._tag === "Left" && deferred.left).toBeInstanceOf(
      ProviderRefusedDeferred,
    );
    respondWithStatuses([503], null);
    const failed = await request({ retryLimit: 0 });
    expect(failed._tag === "Left" && failed.left).toBeInstanceOf(
      ProviderFailure,
    );
    respondWithStatuses([429], null);
    const kept = await request({ retryLimit: 0, deferStatuses: [] });
    expect(kept._tag === "Left" && kept.left).toBeInstanceOf(ProviderFailure);
  });
});

describe("provider HTTP timeouts", () => {
  const timingOut = () => {
    let requests = 0;
    globalThis.fetch = Object.assign(
      async () => {
        requests++;
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
      { preconnect: originalFetch.preconnect },
    );
    return () => requests;
  };

  test("a request that still times out after its in-place retries defers the chunk", async () => {
    const requests = timingOut();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          Effect.either(
            fetchProviderResponse({
              url: "https://provider.example/inventory",
              context: "Example inventory",
              retry: { timeoutMs: 20_000, retryLimit: 1, jitter: false },
            }),
          ),
        );
        yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(requests()).toBe(2);
    expect(result._tag).toBe("Left");
    if (result._tag !== "Left") return;
    expect(result.left).toBeInstanceOf(ProviderRefusedDeferred);
    if (result.left instanceof ProviderRefusedDeferred) {
      expect(result.left.failure.fault).toEqual({
        kind: "timeout",
        afterMs: 20_000,
      });
      expect(result.left.message).toContain("within 20 s (timed out)");
    }
  });

  test("a caller that opts out keeps the timeout as a failure", async () => {
    timingOut();
    const result = await Effect.runPromise(
      Effect.either(
        fetchProviderResponse({
          url: "https://provider.example/inventory",
          context: "Example inventory",
          retry: { retryLimit: 0, deferTimeouts: false },
        }),
      ),
    );
    expect(result._tag === "Left" && result.left).toBeInstanceOf(
      ProviderFailure,
    );
  });

  /** A provider that sends 200 headers and the first byte of a page, then
   * stalls its body. */
  const stallingBody = () => {
    let requests = 0;
    globalThis.fetch = Object.assign(
      async () => {
        requests++;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(" "));
            },
          }),
          { headers: { "content-type": "text/html" } },
        );
      },
      { preconnect: originalFetch.preconnect },
    );
    return () => requests;
  };

  /** A body read that settles only when its signal aborts. */
  const readUntilAborted =
    (seen: { signal: AbortSignal | null }) =>
    (_response: Response, signal: AbortSignal) => {
      seen.signal = signal;
      return new Promise<string>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    };

  test("a body read in the request attempt that stalls defers and aborts its read", async () => {
    stallingBody();
    const seen: { signal: AbortSignal | null } = { signal: null };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          Effect.either(
            fetchProviderBody({
              url: "https://provider.example/page",
              context: "Example page",
              retry: { timeoutMs: 20_000, retryLimit: 0 },
              read: readUntilAborted(seen),
            }),
          ),
        );
        yield* TestClock.adjust("19999 millis");
        expect(seen.signal?.aborted).toBe(false);
        yield* TestClock.adjust("1 millis");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(seen.signal?.aborted).toBe(true);
    expect(result._tag === "Left" && result.left).toBeInstanceOf(
      ProviderRefusedDeferred,
    );
    if (
      result._tag === "Left" &&
      result.left instanceof ProviderRefusedDeferred
    ) {
      expect(result.left.failure.fault).toEqual({
        kind: "timeout",
        afterMs: 20_000,
      });
      expect(ProviderChunkClock.cooldownOf(result.left)).toEqual({
        delayMs: 5 * 60_000,
        doubling: true,
        limitMs: 60 * 60_000,
        retryAfterMs: 0,
      });
    }
  });

  test("a stalled body is retried in place like a stalled request", async () => {
    const requests = stallingBody();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          Effect.either(
            fetchProviderBody({
              url: "https://provider.example/page",
              context: "Example page",
              retry: { timeoutMs: 20_000, retryLimit: 1, jitter: false },
              read: readUntilAborted({ signal: null }),
            }),
          ),
        );
        yield* TestClock.adjust("20 seconds");
        expect(requests()).toBe(1);
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("20 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(requests()).toBe(2);
    expect(result._tag === "Left" && result.left).toBeInstanceOf(
      ProviderRefusedDeferred,
    );
  });

  test("a caller that opts out keeps a stalled body as a timeout failure", async () => {
    stallingBody();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          Effect.either(
            fetchProviderBody({
              url: "https://provider.example/page",
              context: "Example page",
              retry: { timeoutMs: 20_000, retryLimit: 0, deferTimeouts: false },
              read: readUntilAborted({ signal: null }),
            }),
          ),
        );
        yield* TestClock.adjust("20 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(result._tag === "Left" && result.left).toBeInstanceOf(
      ProviderFailure,
    );
    if (result._tag === "Left" && result.left instanceof ProviderFailure)
      expect(result.left.fault).toEqual({ kind: "timeout", afterMs: 20_000 });
  });

  // The request's own abort signal also aborts the body. On real timers it
  // must not beat the attempt's timer, or a stalled body fails as an
  // unreadable body instead of deferring.
  test.each([
    {
      label: "fetchProviderBody",
      read: fetchProviderBody({
        url: "https://provider.example/page",
        context: "Example page",
        retry: { timeoutMs: 1_000, retryLimit: 0, retryNetworkErrors: false },
        read: (response, signal) =>
          readIPullUPullResponseText(response, "Example page", signal),
      }),
    },
    {
      label: "fetchProviderText",
      read: fetchProviderText({
        url: "https://provider.example/page",
        context: "Example page",
        retry: { timeoutMs: 1_000, retryLimit: 0, retryNetworkErrors: false },
      }),
    },
  ])(
    "a body that stalls on real timers defers through $label",
    async ({ read }) => {
      const { deferral, error } = await deferralForBodyStall(read, "text/html");
      expect(error).toBeInstanceOf(ProviderRefusedDeferred);
      if (deferral instanceof ProviderRefusedDeferred)
        expect(deferral.failure.fault).toEqual({
          kind: "timeout",
          afterMs: 1_000,
        });
    },
    10_000,
  );
});

describe("provider HTTP JSON decoding", () => {
  test("parses and validates a provider response at the transport boundary", async () => {
    respondWith('{"page":3}');

    const result = await Effect.runPromise(
      fetchProviderJson({
        url: "https://provider.example/inventory",
        context: "Example inventory",
        schema: Schema.Struct({ page: Schema.Int }),
      }),
    );

    expect(result).toEqual({ page: 3 });
  });

  test("identifies invalid JSON with provider context", async () => {
    respondWith("not-json");

    await expect(
      Effect.runPromise(
        fetchProviderJson({
          url: "https://provider.example/inventory",
          context: "Example inventory",
          schema: Schema.Struct({ page: Schema.Int }),
        }),
      ),
    ).rejects.toThrow("Example inventory returned invalid JSON");
  });

  test("identifies schema-invalid data with provider context", async () => {
    respondWith('{"page":"three"}');

    await expect(
      Effect.runPromise(
        fetchProviderJson({
          url: "https://provider.example/inventory",
          context: "Example inventory",
          schema: Schema.Struct({ page: Schema.Int }),
        }),
      ),
    ).rejects.toThrow("Example inventory returned invalid data");
  });
});

describe("provider HTTP redirect policy", () => {
  test.each(["manual", "error"] as const)(
    "%s prevents a request to the redirect destination",
    async (redirect) => {
      const paths: string[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const path = new URL(request.url).pathname;
          paths.push(path);
          return path === "/inventory"
            ? Response.redirect(new URL("/other-yard", request.url), 302)
            : new Response("Foreign inventory");
        },
      });
      try {
        const result = await Effect.runPromise(
          fetchProviderResponse({
            url: new URL("/inventory", server.url).href,
            context: "Owned public inventory",
            redirect,
            retry: { retryLimit: 0 },
          }).pipe(Effect.either),
        );
        expect(paths).toEqual(["/inventory"]);
        if (redirect === "manual") {
          expect(result._tag).toBe("Right");
          if (result._tag === "Right") {
            expect(result.right.status).toBe(302);
            await result.right.body?.cancel();
          }
        } else {
          expect(result._tag).toBe("Left");
        }
      } finally {
        await server.stop(true);
      }
    },
  );
});

// A body read after `fetchProviderResponse` is bounded only by the request's
// abort signal, so a stalled body fails as unreadable instead of deferring.
// Every provider client reads its body in `fetchProviderBody`, under the
// attempt's own timer.
test("no provider client reads a body outside the shared attempt timer", () => {
  const readers = readdirSync(import.meta.dir)
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        file !== "provider-http-client.ts",
    )
    .filter((file) =>
      /\bfetchProviderResponse\(/.test(
        readFileSync(join(import.meta.dir, file), "utf8"),
      ),
    );
  expect(readers).toEqual([]);
});

describe("URG_LANE_REQUEST_RETRY deferral diagnostics", () => {
  test("records HTTP status, raw retry-after header, and elapsedMs on 429, 5xx, timeout, and mid-crawl 403 deferrals", async () => {
    // 1. HTTP 429 with Retry-After header
    globalThis.fetch = Object.assign(
      async () =>
        new Response(null, {
          status: 429,
          headers: { "Retry-After": "120" },
        }),
      { preconnect: originalFetch.preconnect },
    );
    const rateLimited = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(testTime);
        return yield* Effect.either(
          fetchProviderBody({
            url: "https://provider.example/parts/HONDA",
            context: "URG test",
            retry: URG_LANE_REQUEST_RETRY,
            read: (res) => res.text(),
          }),
        );
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(rateLimited._tag).toBe("Left");
    if (rateLimited._tag === "Left") {
      expect(rateLimited.left).toBeInstanceOf(ProviderRefusedDeferred);
      const deferral = rateLimited.left as ProviderRefusedDeferred;
      expect(ProviderChunkClock.diagnosticOf(deferral)).toEqual({
        status: 429,
        retryAfter: "120",
        elapsedMs: 0,
      });
      expect(ProviderChunkClock.isServerRefusalDeferral(deferral)).toBe(true);
    }

    // 2. HTTP 503 without Retry-After header (transient)
    let resolve503: ((res: Response) => void) | null = null;
    globalThis.fetch = Object.assign(
      () =>
        new Promise<Response>((resolve) => {
          resolve503 = resolve;
        }),
      { preconnect: originalFetch.preconnect },
    );
    const unavailable = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(testTime);
        const fiber = yield* Effect.fork(
          Effect.either(
            fetchProviderBody({
              url: "https://provider.example/parts/HONDA",
              context: "URG test",
              retry: URG_LANE_REQUEST_RETRY,
              read: (res) => res.text(),
            }),
          ),
        );
        yield* TestClock.adjust("1250 millis");
        yield* Effect.sync(() => {
          resolve503?.(new Response(null, { status: 503 }));
        });
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(unavailable._tag).toBe("Left");
    if (unavailable._tag === "Left") {
      expect(unavailable.left).toBeInstanceOf(ProviderRefusedDeferred);
      const deferral = unavailable.left as ProviderRefusedDeferred;
      expect(ProviderChunkClock.diagnosticOf(deferral)).toEqual({
        status: 503,
        retryAfter: null,
        elapsedMs: 1250,
      });
      expect(ProviderChunkClock.isServerRefusalDeferral(deferral)).toBe(false);
    }

    // 3. Timeout at 20 s (transient)
    globalThis.fetch = Object.assign(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
      { preconnect: originalFetch.preconnect },
    );
    const timedOut = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(testTime);
        const fiber = yield* Effect.fork(
          Effect.either(
            fetchProviderBody({
              url: "https://provider.example/parts/HONDA",
              context: "URG test",
              retry: URG_LANE_REQUEST_RETRY,
              read: (res) => res.text(),
            }),
          ),
        );
        yield* TestClock.adjust("20 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(timedOut._tag).toBe("Left");
    if (timedOut._tag === "Left") {
      expect(timedOut.left).toBeInstanceOf(ProviderRefusedDeferred);
      const deferral = timedOut.left as ProviderRefusedDeferred;
      expect(ProviderChunkClock.diagnosticOf(deferral)).toEqual({
        status: "timeout",
        retryAfter: null,
        elapsedMs: 20_000,
      });
      expect(ProviderChunkClock.isServerRefusalDeferral(deferral)).toBe(false);
    }

    // 4. Mid-crawl HTTP 403 ProviderNotReadyDeferred thrown inside `read` (refusal)
    let resolve403: ((res: Response) => void) | null = null;
    globalThis.fetch = Object.assign(
      () =>
        new Promise<Response>((resolve) => {
          resolve403 = resolve;
        }),
      { preconnect: originalFetch.preconnect },
    );
    const forbidden = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(testTime);
        const fiber = yield* Effect.fork(
          Effect.either(
            fetchProviderBody({
              url: "https://provider.example/parts/HONDA",
              context: "URG test",
              retry: URG_LANE_REQUEST_RETRY,
              read: async (res) => {
                if (res.status === 403) {
                  throw new ProviderNotReadyDeferred({
                    provider: "URG test",
                    detail: "HTTP 403 mid-crawl refusal",
                    cooldown: {
                      delayMs: 600_000,
                      doubling: true,
                      limitMs: 3_600_000,
                    },
                  });
                }
                return res.text();
              },
            }),
          ),
        );
        yield* TestClock.adjust("320 millis");
        yield* Effect.sync(() => {
          resolve403?.(
            new Response("Forbidden", {
              status: 403,
              headers: { "Retry-After": "600" },
            }),
          );
        });
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    expect(forbidden._tag).toBe("Left");
    if (forbidden._tag === "Left") {
      expect(forbidden.left).toBeInstanceOf(ProviderNotReadyDeferred);
      const deferral = forbidden.left as ProviderNotReadyDeferred;
      expect(ProviderChunkClock.diagnosticOf(deferral)).toEqual({
        status: 403,
        retryAfter: "600",
        elapsedMs: 320,
      });
      expect(ProviderChunkClock.isServerRefusalDeferral(deferral)).toBe(true);
    }
  });
});
