import { Redacted } from "effect";

export type StripeTransport = (url: URL, init: RequestInit) => Promise<Response>;

export const STRIPE_API_BASE = "https://api.stripe.com/v1/";
export const STRIPE_API_VERSION = "2026-11-18.endive";

const STRIPE_GET_RETRY_DELAYS_MS = [150, 350] as const;
const MAX_RETRY_AFTER_MS = 1_000;
const DEFAULT_MAX_TIMEOUT_ATTEMPTS = 2;

export class StripeGetTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Stripe GET timed out after ${timeoutMs}ms`);
    this.name = "StripeGetTimeoutError";
  }
}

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

const raceTransportWithAbort = async (
  operation: Promise<Response>,
  signal?: AbortSignal,
): Promise<Response> => {
  if (!signal) return operation;

  if (signal.aborted) {
    void operation.then(cancelStripeResponseBody, () => undefined);
    throw abortError(signal);
  }

  let onAbort: (() => void) | undefined;

  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(abortError(signal));
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });

  void operation.then(
    (response) => {
      if (signal.aborted) void cancelStripeResponseBody(response);
    },
    () => undefined,
  );

  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
};

const readBodyWithAbort = async (response: Response, signal?: AbortSignal): Promise<string> => {
  if (!signal) return response.text();

  if (signal.aborted) {
    await cancelStripeResponseBody(response);
    throw abortError(signal);
  }

  const body = response.body;

  if (body === null) return "";

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let onAbort: (() => void) | undefined;

  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(abortError(signal));
      void reader.cancel().catch(() => undefined);
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });

  aborted.catch(() => undefined);

  try {
    for (;;) {
      const next = reader.read();
      next.catch(() => undefined);

      const { done, value } = await Promise.race([next, aborted]);

      if (signal.aborted) throw abortError(signal);

      if (done) break;

      chunks.push(decoder.decode(value, { stream: true }));
    }

    chunks.push(decoder.decode());

    return chunks.join("");
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);

    reader.releaseLock();
  }
};

export interface StripeGetResult {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

export interface StripeGetRequest {
  readonly transport: StripeTransport;
  readonly token: Redacted.Redacted<string>;
  readonly path: string;
  readonly signal?: AbortSignal;
  readonly attemptTimeoutMs?: number;
  readonly maxTimeoutAttempts?: number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

/**
 * Bounded transient retry helper for idempotent Stripe `GET` requests only.
 *
 * Always sends `method: "GET"` with `body: null` and `redirect: "manual"`, and
 * reads the response body text inside the retry loop so mid-body resets and
 * per-attempt timeouts recover cleanly. Retries up to 2 times (3 total attempts;
 * capped at `maxTimeoutAttempts` for per-attempt timeouts) on HTTP
 * 429/500/502/503/504, per-attempt timeouts, or non-abort transport/body errors,
 * cancelling discarded response bodies and capping `Retry-After` to 1s. Never
 * retries 4xx non-rate-limit errors, caller-aborted requests, or mutating methods.
 */
export const stripeGet = async (request: StripeGetRequest): Promise<StripeGetResult> => {
  const url = new URL(STRIPE_API_BASE + request.path);
  const sleep = request.sleep ?? sleepWithSignal;
  const now = request.now ?? Date.now;
  const maxTimeoutAttempts = request.maxTimeoutAttempts ?? DEFAULT_MAX_TIMEOUT_ATTEMPTS;
  let timeoutFailures = 0;

  for (let attempt = 0; ; attempt += 1) {
    if (request.signal?.aborted) {
      throw abortError(request.signal);
    }

    const defaultDelayMs = STRIPE_GET_RETRY_DELAYS_MS[attempt];
    const attemptTimeoutMs = request.attemptTimeoutMs;
    const attemptController = attemptTimeoutMs !== undefined ? new AbortController() : undefined;
    let attemptTimedOut = false;
    let attemptTimer: ReturnType<typeof setTimeout> | undefined;
    let onCallerAbort: (() => void) | undefined;

    if (attemptController && attemptTimeoutMs !== undefined) {
      if (request.signal) {
        onCallerAbort = () => {
          attemptController.abort(abortError(request.signal));
        };

        request.signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      attemptTimer = setTimeout(() => {
        attemptTimedOut = true;
        attemptController.abort(new StripeGetTimeoutError(attemptTimeoutMs));
      }, attemptTimeoutMs);
    }

    const attemptSignal = attemptController?.signal ?? request.signal;
    let retryableFailure = true;
    let retryDelayMs: number | undefined;

    try {
      const response = await raceTransportWithAbort(
        request.transport(url, {
          method: "GET",
          headers: {
            authorization: "Bearer " + Redacted.value(request.token),
            "stripe-version": STRIPE_API_VERSION,
          },
          body: null,
          redirect: "manual",
          ...(attemptSignal ? { signal: attemptSignal } : undefined),
        }),
        attemptSignal,
      );

      if (isTransientStripeStatus(response.status) && defaultDelayMs !== undefined) {
        retryDelayMs =
          parseRetryAfterMs(response.headers.get("retry-after"), now()) ?? defaultDelayMs;
        await cancelStripeResponseBody(response);
      } else {
        // Never retry a non-rate-limit 4xx even if reading its error body fails.
        retryableFailure = response.ok || isTransientStripeStatus(response.status);

        const text = await readBodyWithAbort(response, attemptSignal);

        return {
          ok: response.ok,
          status: response.status,
          headers: response.headers,
          text,
        };
      }
    } catch (error) {
      if (request.signal?.aborted) {
        throw error;
      }

      if (attemptTimedOut && attemptTimeoutMs !== undefined) {
        timeoutFailures += 1;

        if (defaultDelayMs === undefined || timeoutFailures >= maxTimeoutAttempts) {
          throw new StripeGetTimeoutError(attemptTimeoutMs);
        }

        retryDelayMs = defaultDelayMs;
      } else {
        const aborted =
          (error instanceof Error && error.name === "AbortError") ||
          (error instanceof DOMException && error.name === "AbortError");

        if (!retryableFailure || aborted || defaultDelayMs === undefined) {
          throw error;
        }

        retryDelayMs = defaultDelayMs;
      }
    } finally {
      if (attemptTimer !== undefined) clearTimeout(attemptTimer);

      if (onCallerAbort) request.signal?.removeEventListener("abort", onCallerAbort);
    }

    if (retryDelayMs !== undefined) {
      await sleep(retryDelayMs, request.signal);
    }
  }
};
