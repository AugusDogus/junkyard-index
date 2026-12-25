import { Effect, Fiber, TestClock, TestContext } from "effect";
import {
  ProviderChunkClock,
  type ProviderChunkDeferral,
} from "./provider-chunk-clock";
import type { ProviderRefusalFault } from "./provider-failure";

/** The refusals a client on the shared request path classifies before its
 * own response checks, with the fault each one carries. */
export type SharedRefusal = {
  label: string;
  status: number;
  retryAfter: string | null;
  fault: ProviderRefusalFault;
};

/** A mutable array, since `test.each` takes one. */
export const SHARED_REFUSALS: SharedRefusal[] = [
  {
    label: "HTTP 429 with Retry-After",
    status: 429,
    retryAfter: "120",
    fault: { kind: "rate-limited", status: 429, retryAfterMs: 120_000 },
  },
  {
    label: "HTTP 429 without Retry-After",
    status: 429,
    retryAfter: null,
    fault: { kind: "rate-limited", status: 429, retryAfterMs: null },
  },
  {
    label: "HTTP 500",
    status: 500,
    retryAfter: null,
    fault: { kind: "origin-unavailable", status: 500, retryAfterMs: null },
  },
  {
    label: "HTTP 503",
    status: 503,
    retryAfter: null,
    fault: { kind: "origin-unavailable", status: 503, retryAfterMs: null },
  },
];

function stubFetch(
  respond: (init: RequestInit | undefined) => Promise<Response>,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (_input: string | URL | Request, init?: RequestInit) => respond(init),
    { preconnect: original.preconnect },
  );
  return () => {
    globalThis.fetch = original;
  };
}

/** Runs `read` once against a provider that answers `refusal`: the deferral
 * it failed with (null when it failed otherwise or succeeded), the requests it
 * sent, and whether the refusal's unread body was released. */
export async function deferralForRefusal(
  read: Effect.Effect<unknown, unknown>,
  refusal: SharedRefusal,
) {
  let requests = 0;
  let released = false;
  const restore = stubFetch(async () => {
    requests++;
    return new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          released = true;
        },
      }),
      {
        status: refusal.status,
        headers: {
          "content-type": "text/html",
          ...(refusal.retryAfter === null
            ? {}
            : { "retry-after": refusal.retryAfter }),
        },
      },
    );
  });
  try {
    const result = await Effect.runPromise(Effect.either(read));
    const deferral: ProviderChunkDeferral | null =
      result._tag === "Left"
        ? ProviderChunkClock.deferralOf(result.left)
        : null;
    return { deferral, requests, released };
  } finally {
    restore();
  }
}

const TIMER_SPEED = 20;

/** Runs every real timer `TIMER_SPEED` times faster until the returned
 * function is called. Timers keep their order, so a request timer that fires
 * before the attempt's own deadline still wins, as it would in production. */
function speedUpTimers(): () => void {
  const { setTimeout: realSetTimeout } = globalThis;
  const realAbortTimeout = AbortSignal.timeout;
  Object.assign(globalThis, {
    setTimeout: (
      handler: (...args: unknown[]) => void,
      ms = 0,
      ...args: unknown[]
    ) => realSetTimeout(handler, ms / TIMER_SPEED, ...args),
  });
  AbortSignal.timeout = (ms) =>
    realAbortTimeout.call(AbortSignal, ms / TIMER_SPEED);
  return () => {
    globalThis.setTimeout = realSetTimeout;
    AbortSignal.timeout = realAbortTimeout;
  };
}

/** Runs `read` on real, sped-up timers against a local server that sends 200
 * headers and the first bytes of a `contentType` body, then stalls: the
 * deferral it failed with (null when it failed otherwise or succeeded) and the
 * error it failed with. The fetch is real, so the request's abort signal also
 * bounds the body, as in production. */
export async function deferralForBodyStall(
  read: Effect.Effect<unknown, unknown>,
  contentType: string,
) {
  const encoder = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Keep the stalled connection open past the default 10 s idle timeout.
    idleTimeout: 0,
    fetch: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(" "));
          },
        }),
        { headers: { "content-type": contentType } },
      ),
  });
  const realFetch = globalThis.fetch;
  const restore = stubFetch(async (init) => {
    const response = await realFetch(server.url, init);
    // A fresh envelope keeps the real body stream but not the local URL, so
    // the client's owned-URL check passes and it reads the stalled body.
    return new Response(response.body, {
      status: response.status,
      headers: response.headers,
    });
  });
  const restoreTimers = speedUpTimers();
  try {
    const result = await Effect.runPromise(Effect.either(read));
    const error = result._tag === "Left" ? result.left : null;
    const deferral: ProviderChunkDeferral | null =
      error === null ? null : ProviderChunkClock.deferralOf(error);
    return { deferral, error };
  } finally {
    restoreTimers();
    restore();
    await server.stop(true);
  }
}

/** Runs `read` against a provider that never answers, moving the test clock
 * past `afterMs`: the deferral it failed with (null when it failed otherwise
 * or succeeded), the requests it sent, and whether the request was aborted. */
export async function deferralForTimeout(
  read: Effect.Effect<unknown, unknown>,
  afterMs: number,
) {
  let requests = 0;
  let aborted = false;
  const restore = stubFetch(
    (init) =>
      new Promise<Response>((_resolve, reject) => {
        requests++;
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
  );
  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(Effect.either(read));
        yield* TestClock.adjust(afterMs);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    const deferral: ProviderChunkDeferral | null =
      result._tag === "Left"
        ? ProviderChunkClock.deferralOf(result.left)
        : null;
    return { deferral, requests, aborted };
  } finally {
    restore();
  }
}
