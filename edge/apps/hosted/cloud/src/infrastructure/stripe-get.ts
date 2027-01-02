import { Redacted } from "effect";

export type StripeTransport = (url: URL, init: RequestInit) => Promise<Response>;

export const STRIPE_API_BASE = "https://api.stripe.com/v1/";
export const STRIPE_API_VERSION = "2026-11-18.endive";

const STRIPE_GET_RETRY_DELAYS_MS = [150, 350] as const;
const MAX_RETRY_AFTER_MS = 1_000;

export const isTransientStripeStatus = (status: number): boolean =>
  status === 429 || status === 500 || status === 502 || status === 503 || status === 504;

export const cancelStripeResponseBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation failures on discarded responses.
  }
};

const abortError = (signal?: AbortSignal): Error => {
  if (signal?.reason instanceof Error) return signal.reason;

  return new DOMException("The operation was aborted.", "AbortError");
};

const parseRetryAfterMs = (header: string | null, nowMs: number): number | null => {
  if (header === null) return null;

  const trimmed = header.trim();

  if (trimmed.length === 0) return null;

  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);

    return Number.isFinite(seconds) && seconds > 0
      ? Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS)
      : null;
  }

  const parsedDateMs = Date.parse(trimmed);

  if (!Number.isFinite(parsedDateMs)) return null;

  const deltaMs = parsedDateMs - nowMs;

  return deltaMs > 0 ? Math.min(deltaMs, MAX_RETRY_AFTER_MS) : null;
};

const sleepWithSignal = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
};

export interface StripeGetRequest {
  readonly transport: StripeTransport;
  readonly token: Redacted.Redacted<string>;
  readonly path: string;
  readonly signal?: AbortSignal;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

/**
 * Bounded transient retry helper for idempotent Stripe `GET` requests only.
 *
 * Always sends `method: "GET"` with `body: null` and `redirect: "manual"`.
 * Retries up to 2 times (3 total attempts) on HTTP 429/500/502/503/504 or
 * non-abort network/transport errors, cancelling discarded response bodies and
 * capping `Retry-After` to 1s. Never retries 4xx non-rate-limit errors,
 * aborted requests, or mutating methods.
 */
export const stripeGet = async (request: StripeGetRequest): Promise<Response> => {
  const url = new URL(STRIPE_API_BASE + request.path);
  const sleep = request.sleep ?? sleepWithSignal;
  const now = request.now ?? Date.now;

  for (let attempt = 0; ; attempt += 1) {
    if (request.signal?.aborted) {
      throw abortError(request.signal);
    }

    const defaultDelayMs = STRIPE_GET_RETRY_DELAYS_MS[attempt];
    let response: Response;

    try {
      response = await request.transport(url, {
        method: "GET",
        headers: {
          authorization: "Bearer " + Redacted.value(request.token),
          "stripe-version": STRIPE_API_VERSION,
        },
        body: null,
        redirect: "manual",
        ...(request.signal ? { signal: request.signal } : undefined),
      });
    } catch (error) {
      const aborted =
        request.signal?.aborted === true ||
        (error instanceof Error && error.name === "AbortError") ||
        (error instanceof DOMException && error.name === "AbortError");

      if (aborted || defaultDelayMs === undefined) {
        throw error;
      }

      await sleep(defaultDelayMs, request.signal);
      continue;
    }

    if (!isTransientStripeStatus(response.status) || defaultDelayMs === undefined) {
      return response;
    }

    const delayMs = parseRetryAfterMs(response.headers.get("retry-after"), now()) ?? defaultDelayMs;

    await cancelStripeResponseBody(response);
    await sleep(delayMs, request.signal);
  }
};
