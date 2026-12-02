import { fetchCrawlDocument } from "./crawl-traffic";
import { Clock, Duration, Effect, Schedule, Schema } from "effect";
import { ProviderRequestError } from "./errors";
import { ProviderFailure } from "./provider-failure";
import {
  ProviderRefusedDeferred,
  type DeferralCooldown,
} from "./provider-chunk-clock";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const DEFAULT_RETRYABLE_STATUS_CODES = [429, 502, 503, 504] as const;
/** A recorded Retry-After never exceeds a day, so a huge or overflowing value
 * stays finite and serializable. */
const MAX_RECORDED_RETRY_AFTER_MS = 24 * 60 * 60_000;

export type ProviderRetryPolicy = {
  timeoutMs: number;
  retryLimit: number;
  retryBaseDelayMs: number;
  /** Refusals (429 and 5xx) retried in place; any other refusal fails at once. */
  retryableStatusCodes: ReadonlyArray<number>;
  retryNetworkErrors: boolean;
  jitter: boolean;
  /** The longest Retry-After waited out in place. A longer one is not waited
   * in place, so a step never sleeps for a provider's long cooldown: a
   * `retryableStatusCodes` 5xx defers the chunk, and any other refusal fails
   * unless `deferStatuses` defers it. */
  maxRetryAfterMs: number;
  /** Refusal statuses that, once in-place retries end, defer the chunk
   * (`ProviderRefusedDeferred`) instead of failing it. HTTP 429 by default:
   * rerunning a step seconds later only sends more requests into the limit.
   * A caller that keeps its own 429 cooldown sets `[]`. */
  deferStatuses: ReadonlyArray<number>;
  /** Whether a request that still times out after its in-place retries
   * defers the chunk instead of failing it. Production timeouts are brief and
   * per page (Nov 30: Aviation and Central on different pages a minute apart,
   * each passing on a later try), so a later chunk succeeds where two step
   * retries seconds apart do not. */
  deferTimeouts: boolean;
  /** How the source waits out a deferred refusal or timeout, raised to the
   * provider's Retry-After. */
  cooldown: DeferralCooldown;
};

const DEFAULT_RETRY_POLICY: ProviderRetryPolicy = {
  timeoutMs: 30_000,
  retryLimit: 4,
  retryBaseDelayMs: 1_000,
  retryableStatusCodes: DEFAULT_RETRYABLE_STATUS_CODES,
  retryNetworkErrors: true,
  jitter: true,
  maxRetryAfterMs: 60_000,
  deferStatuses: [429],
  deferTimeouts: true,
  // Retries at 5, 15, 35 and 60 minutes. An hour bounds how long a run
  // holds its shared host claims while a provider keeps refusing it.
  cooldown: { delayMs: 5 * 60_000, doubling: true, limitMs: 60 * 60_000 },
};

export interface ProviderRequestGate {
  <A, E, R>(request: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
}

type ProviderRequestParams = {
  url: string;
  yard?: string;
  context: string;
  method?: "GET" | "POST";
  redirect?: RequestRedirect;
  body?: string;
  headers?: Record<string, string> | (() => Record<string, string>);
  requestGate?: ProviderRequestGate;
  dispatch?: typeof fetchCrawlDocument;
  /** Runs on a response that is not a refusal: HTTP 429 and 5xx fail as a
   * `ProviderFailure` before it is called. */
  onResponse?: (response: Response) => void;
  /** Observes every refusal, including ones retried in place. */
  onRefusal?: (failure: ProviderFailure) => void;
  retry?: Partial<ProviderRetryPolicy>;
};

function resolveRetryPolicy(
  retry: Partial<ProviderRetryPolicy> | undefined,
): ProviderRetryPolicy {
  return { ...DEFAULT_RETRY_POLICY, ...retry };
}

function isRetryableError(error: Error, policy: ProviderRetryPolicy): boolean {
  if (error instanceof ProviderFailure && error.kind === "timeout") return true;
  if (error instanceof ProviderFailure) {
    const refusal = error.refusal;
    return (
      refusal !== null &&
      policy.retryableStatusCodes.includes(refusal.status) &&
      (refusal.retryAfterMs ?? 0) <= policy.maxRetryAfterMs
    );
  }
  return policy.retryNetworkErrors && error instanceof ProviderRequestError;
}

export function parseRetryAfterMs(value: string | null, now: number): number {
  if (value === null) return 0;
  if (/^\d+$/.test(value)) {
    const delayMs = Number(value) * 1_000;
    return Number.isSafeInteger(delayMs) ? delayMs : Infinity;
  }

  let httpDate = value;
  const rfc850 =
    /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(
      value,
    );
  const asctime =
    /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(
      value,
    );
  if (rfc850) {
    const [, weekday, day, month, shortYear, time] = rfc850;
    const futureLimit = new Date(now);
    futureLimit.setUTCFullYear(futureLimit.getUTCFullYear() + 50);
    let year =
      Math.floor(futureLimit.getUTCFullYear() / 100) * 100 + Number(shortYear);
    const formatDate = () =>
      `${weekday?.slice(0, 3)}, ${day} ${month} ${year} ${time} GMT`;
    // RFC 9110 interprets two-digit years at most 50 years in the future.
    if (Date.parse(formatDate()) > futureLimit.getTime()) year -= 100;
    httpDate = formatDate();
  } else if (asctime) {
    const [, weekday, month, day, time, year] = asctime;
    httpDate = `${weekday}, ${day?.trim().padStart(2, "0")} ${month} ${year} ${time} GMT`;
  }

  const retryAt = Date.parse(httpDate);
  // Round-trip validation rejects non-HTTP dates and normalized invalid dates.
  return Number.isNaN(retryAt) || new Date(retryAt).toUTCString() !== httpDate
    ? 0
    : Math.max(0, retryAt - now);
}

/** The refusal `response` carries, if it is HTTP 429 or 5xx. */
function refusalOf(
  response: Response,
  context: string,
  now: number,
): ProviderFailure | null {
  const header = response.headers.get("Retry-After");
  const retryAfterMs =
    header === null
      ? null
      : Math.min(parseRetryAfterMs(header, now), MAX_RECORDED_RETRY_AFTER_MS);
  if (response.status === 429)
    return new ProviderFailure({
      context,
      fault: { kind: "rate-limited", status: 429, retryAfterMs },
    });
  if (response.status >= 500 && response.status <= 599)
    return new ProviderFailure({
      context,
      fault: {
        kind: "origin-unavailable",
        status: response.status,
        retryAfterMs,
      },
    });
  return null;
}

function buildRetrySchedule(policy: ProviderRetryPolicy) {
  const schedule = Schedule.intersect(
    Schedule.recurs(policy.retryLimit),
    Schedule.exponential(Duration.millis(policy.retryBaseDelayMs), 2),
  );
  const backoff = policy.jitter ? schedule.pipe(Schedule.jittered) : schedule;
  return backoff.pipe(
    Schedule.zipRight(Schedule.identity<Error>()),
    Schedule.whileInput((error) => isRetryableError(error, policy)),
    // Apply the provider's minimum after jitter so it cannot shorten the
    // wait. `isRetryableError` bounds it by `maxRetryAfterMs`.
    Schedule.modifyDelay((error, delay) =>
      Duration.millis(
        Math.max(
          Duration.toMillis(delay),
          (error instanceof ProviderFailure
            ? error.refusal?.retryAfterMs
            : null) ?? 0,
        ),
      ),
    ),
  );
}

export function fetchProviderResponse(
  params: ProviderRequestParams,
): Effect.Effect<Response, Error> {
  const policy = resolveRetryPolicy(params.retry);
  const requestAttempt = Effect.gen(function* () {
    const requestHeaders =
      typeof params.headers === "function" ? params.headers() : params.headers;
    const response = yield* Effect.tryPromise({
      // Interrupting the request aborts the fetch as well as the timeout.
      try: (interruption) =>
        (params.dispatch ?? fetchCrawlDocument)(
          params.url,
          {
            method: params.method ?? "GET",
            redirect: params.redirect,
            body: params.body,
            headers: {
              "User-Agent": DEFAULT_USER_AGENT,
              Accept: "application/json,text/html;q=0.9,*/*;q=0.8",
              ...requestHeaders,
            },
            signal: AbortSignal.any([
              interruption,
              AbortSignal.timeout(policy.timeoutMs),
            ]),
          },
          params.yard,
        ).then((response) => {
          // Headers can arrive just before an interruption lands, and then
          // nothing reads this body: release it instead of holding the
          // connection. After the request resumes, its caller owns the body.
          const release = () =>
            void response.body?.cancel().catch(() => undefined);
          if (interruption.aborted) release();
          else interruption.addEventListener("abort", release, { once: true });
          return response;
        }),
      catch: (cause) =>
        cause instanceof DOMException && cause.name === "TimeoutError"
          ? new ProviderFailure({
              context: params.context,
              fault: { kind: "timeout", afterMs: policy.timeoutMs },
            })
          : new ProviderRequestError({ context: params.context, cause }),
    });

    // Classify a refusal before onResponse, so a hook that rejects every
    // non-200 cannot turn a 429 or 5xx into a generic error.
    const refusal = refusalOf(
      response,
      params.context,
      yield* Clock.currentTimeMillis,
    );
    if (refusal) {
      // Release the connection; a failed cancel leaves nothing to recover.
      yield* Effect.promise(() =>
        (response.body?.cancel() ?? Promise.resolve()).catch(() => undefined),
      );
      params.onRefusal?.(refusal);
      return yield* Effect.fail(refusal);
    }

    if (params.onResponse) {
      yield* Effect.try({
        try: () => params.onResponse?.(response),
        catch: (cause) =>
          new ProviderRequestError({ context: params.context, cause }),
      });
    }
    return response;
  });
  const gatedRequest = params.requestGate
    ? params.requestGate(requestAttempt)
    : requestAttempt;

  return gatedRequest.pipe(
    Effect.retry(buildRetrySchedule(policy)),
    Effect.mapError((error) => {
      if (!(error instanceof ProviderFailure)) return error;
      const refusal = error.refusal;
      // A retryable origin outage that asks for longer than the in-place wait
      // defers too, rather than failing for step retries seconds apart.
      return (refusal !== null &&
        (policy.deferStatuses.includes(refusal.status) ||
          (refusal.kind === "origin-unavailable" &&
            policy.retryableStatusCodes.includes(refusal.status) &&
            (refusal.retryAfterMs ?? 0) > policy.maxRetryAfterMs))) ||
        (error.kind === "timeout" && policy.deferTimeouts)
        ? new ProviderRefusedDeferred({
            failure: error,
            cooldown: policy.cooldown,
          })
        : error;
    }),
  );
}

/**
 * One deadline over a request and its body read, for a client that reads the
 * body itself. Pass the body read the interruption signal of its
 * `Effect.tryPromise`, so the deadline aborts it. A miss defers the chunk with
 * `cooldown`, like a request timeout in `fetchProviderResponse`. Give the
 * request a longer `timeoutMs` than this deadline: its timer stays bound to
 * the body, and a body it aborts first fails the read instead of deferring.
 */
export function withProviderDeadline(
  context: string,
  timeoutMs: number,
  cooldown: DeferralCooldown = DEFAULT_RETRY_POLICY.cooldown,
) {
  return <A, E, R>(
    work: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ProviderRefusedDeferred, R> =>
    work.pipe(
      Effect.timeoutFail({
        duration: Duration.millis(timeoutMs),
        onTimeout: () =>
          new ProviderRefusedDeferred({
            failure: new ProviderFailure({
              context,
              fault: { kind: "timeout", afterMs: timeoutMs },
            }),
            cooldown,
          }),
      }),
    );
}

export function fetchProviderText(
  params: ProviderRequestParams & {
    responseError?: (response: Response) => Error;
  },
): Effect.Effect<string, Error> {
  return fetchProviderResponse(params).pipe(
    Effect.flatMap((response) => {
      if (!response.ok) {
        return Effect.fail(
          params.responseError?.(response) ??
            new Error(`${params.context} returned HTTP ${response.status}`),
        );
      }
      return Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) =>
          new Error(
            `${params.context} returned an unreadable body: ${String(cause)}`,
          ),
      });
    }),
  );
}

export function fetchProviderJson<A, I, R>(
  params: ProviderRequestParams & {
    schema: Schema.Schema<A, I, R>;
    responseError?: (response: Response) => Error;
  },
): Effect.Effect<A, Error, R> {
  return fetchProviderText(params).pipe(
    Effect.flatMap((text) =>
      Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: (cause) =>
          new Error(
            `${params.context} returned invalid JSON: ${String(cause)}`,
          ),
      }),
    ),
    Effect.flatMap((body) =>
      Schema.decodeUnknown(params.schema)(body).pipe(
        Effect.mapError(
          (cause) =>
            new Error(
              `${params.context} returned invalid data: ${String(cause)}`,
            ),
        ),
      ),
    ),
  );
}
