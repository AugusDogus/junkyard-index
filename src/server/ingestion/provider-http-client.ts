import {
  observeProviderDocument,
  retainProviderDocument,
  verifiedProviderUtf8,
} from "./ordinary-provider-receipts";
import { fetchCrawlDocument } from "./crawl-traffic";
import { IngestionProxy } from "./ingestion-proxy";
import {
  singleTransientResend,
  TRANSIENT_ORIGIN_STATUSES,
} from "./transient-status";
import { Clock, Duration, Effect, Schedule, Schema } from "effect";
import { ProviderRequestError } from "./errors";
import { ProviderFailure } from "./provider-failure";
import {
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
  type DeferralCooldown,
  type ProviderDeferralDiagnostic,
} from "./provider-chunk-clock";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
export const DEFAULT_RETRYABLE_STATUS_CODES = [
  429,
  ...TRANSIENT_ORIGIN_STATUSES,
] as const;
/** A recorded Retry-After never exceeds a day, so a huge or overflowing value
 * stays finite and serializable. */
const MAX_RECORDED_RETRY_AFTER_MS = 24 * 60 * 60_000;
/** How long after its attempt's timer a request's own abort signal fires.
 * The signal also aborts the body, so it must not beat the attempt's timer,
 * which classifies a miss as a timeout instead of an unreadable body. */
const REQUEST_ABORT_BACKSTOP_MS = 5_000;

export type ProviderRetryPolicy = {
  /** Bounds each attempt: the request, and under `fetchProviderBody` its
   * body read as well. A miss is a `timeout` failure, retried in place and
   * then deferred under `deferTimeouts`. A body read after
   * `fetchProviderResponse` returns is bounded only by the request's abort
   * signal, `REQUEST_ABORT_BACKSTOP_MS` later, and fails instead of
   * deferring, so read it in `fetchProviderBody`. */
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
  /** Opt in only for a complete bounded UTF-8 parser input. */
  receipt?: true | "native-utf8";
  yard?: string;
  /** Strictly opt-in per-request HTTP proxy URL forwarded to `dispatch`. */
  proxy?: string;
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
  const cfRay = response.headers.get("cf-ray")?.trim();
  const refusalContext = cfRay ? `${context} (cf-ray=${cfRay})` : context;
  if (response.status === 429)
    return new ProviderFailure({
      context: refusalContext,
      fault: { kind: "rate-limited", status: 429, retryAfterMs },
    });
  if (response.status >= 500 && response.status <= 599)
    return new ProviderFailure({
      context: refusalContext,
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
  const mayResend = singleTransientResend();
  return backoff.pipe(
    Schedule.zipRight(Schedule.identity<Error>()),
    Schedule.whileInput(
      (error) =>
        isRetryableError(error, policy) &&
        (!(error instanceof ProviderFailure) ||
          error.refusal === null ||
          mayResend(error.refusal.status)),
    ),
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

type ProviderBodyParams<A> = ProviderRequestParams & {
  /** Reads the body inside the attempt, under its `timeoutMs`. Honor
   * `signal`: it aborts when the attempt times out or is interrupted, and the
   * attempt ends only once this read settles, so the body is released. */
  read: (response: Response, signal: AbortSignal) => Promise<A>;
};

const timedOut = (context: string, policy: ProviderRetryPolicy) =>
  new ProviderFailure({
    context,
    fault: { kind: "timeout", afterMs: policy.timeoutMs },
  });

/** One request with the shared retry and deferral policy. Each attempt sends
 * the request and then runs `read` with the rest of its `timeoutMs`. Time
 * spent waiting at the request gate does not count. */
function sendProviderRequest<A>(
  params: ProviderRequestParams,
  read: (
    response: Response,
    timeLeftMs: number,
    startedAt: number,
  ) => Effect.Effect<A, Error>,
): Effect.Effect<A, Error> {
  const policy = resolveRetryPolicy(params.retry);
  let lastAttemptDiagnostic: ProviderDeferralDiagnostic | null = null;

  const requestAttempt = Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    const requestHeaders =
      typeof params.headers === "function" ? params.headers() : params.headers;
    const response = yield* Effect.tryPromise({
      // Interrupting the request aborts the fetch as well as the timeout.
      try: (interruption) => {
        const method = params.method ?? "GET";
        const send = () =>
          (params.dispatch ?? fetchCrawlDocument)(
            params.url,
            {
              method,
              redirect: params.redirect,
              body: params.body,
              headers: {
                "User-Agent": DEFAULT_USER_AGENT,
                Accept: "application/json,text/html;q=0.9,*/*;q=0.8",
                ...requestHeaders,
              },
              signal: AbortSignal.any([
                interruption,
                AbortSignal.timeout(
                  policy.timeoutMs + REQUEST_ABORT_BACKSTOP_MS,
                ),
              ]),
            },
            params.yard,
            params.proxy,
            { timeoutMs: policy.timeoutMs },
          );
        const sent = params.receipt
          ? observeProviderDocument(
              params.url,
              method,
              params.body,
              send,
              params.yard,
            )
          : send();
        return sent.then((response) => {
          // Headers can arrive just before an interruption lands, and then
          // nothing reads this body: release it instead of holding the
          // connection. After the request resumes, its caller owns the body.
          const release = () =>
            void response.body?.cancel().catch(() => undefined);
          if (interruption.aborted) release();
          else interruption.addEventListener("abort", release, { once: true });
          return response;
        });
      },
      catch: (cause) =>
        cause instanceof DOMException && cause.name === "TimeoutError"
          ? timedOut(params.context, policy)
          : new ProviderRequestError({
              context: params.context,
              cause: IngestionProxy.redactError(cause, params.proxy),
            }),
    }).pipe(
      Effect.timeoutFail({
        duration: Duration.millis(policy.timeoutMs),
        onTimeout: () => timedOut(params.context, policy),
      }),
      Effect.tapError((error) =>
        error instanceof ProviderFailure && error.kind === "timeout"
          ? Effect.map(Clock.currentTimeMillis, (now) => {
              lastAttemptDiagnostic = {
                status: "timeout",
                retryAfter: null,
                elapsedMs: Math.max(0, now - startedAt),
              };
            })
          : Effect.void,
      ),
    );

    // Classify a refusal before onResponse, so a hook that rejects every
    // non-200 cannot turn a 429 or 5xx into a generic error.
    const respondedAt = yield* Clock.currentTimeMillis;
    const refusal = refusalOf(response, params.context, respondedAt);
    if (refusal) {
      lastAttemptDiagnostic = {
        status: response.status,
        retryAfter: response.headers.get("Retry-After"),
        elapsedMs: Math.max(0, respondedAt - startedAt),
      };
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
    return { response, startedAt };
  });
  const gatedRequest = params.requestGate
    ? params.requestGate(requestAttempt)
    : requestAttempt;
  const attempt = Effect.flatMap(gatedRequest, ({ response, startedAt }) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      read(response, policy.timeoutMs - (now - startedAt), startedAt).pipe(
        Effect.tapError((error) =>
          error instanceof ProviderFailure && error.kind === "timeout"
            ? Effect.map(Clock.currentTimeMillis, (timedOutAt) => {
                lastAttemptDiagnostic = {
                  status: "timeout",
                  retryAfter: null,
                  elapsedMs: Math.max(0, timedOutAt - startedAt),
                };
              })
            : Effect.void,
        ),
      ),
    ),
  );

  // Suspended so each run of the request gets its own resend allowance.
  return Effect.suspend(() =>
    Effect.retry(attempt, buildRetrySchedule(policy)),
  ).pipe(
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
            ...(lastAttemptDiagnostic !== null
              ? { diagnostic: lastAttemptDiagnostic }
              : {}),
          })
        : error;
    }),
  );
}

/** The response, once its headers arrive and it is not a refusal. Its
 * caller reads the body, which only the request's abort signal bounds; read
 * it in `fetchProviderBody` instead, so a stalled body defers. */
export function fetchProviderResponse(
  params: ProviderRequestParams,
): Effect.Effect<Response, Error> {
  return sendProviderRequest(params, (response) => Effect.succeed(response));
}

/**
 * The request and its body read (`read`) as one attempt under the policy's
 * `timeoutMs`: a body that stalls is a timeout like a request that does, so
 * it is retried in place and then deferred under `deferTimeouts`, never
 * failed as an unreadable body.
 */
export function fetchProviderBody<A>(
  params: ProviderBodyParams<A>,
): Effect.Effect<A, Error> {
  const policy = resolveRetryPolicy(params.retry);
  return sendProviderRequest(params, (response, timeLeftMs, startedAt) => {
    let pending: Promise<A> | null = null;
    return Effect.tryPromise({
      try: (signal) => {
        pending = params.read(response, signal);
        return pending;
      },
      catch: (cause) =>
        cause instanceof Error
          ? cause
          : new Error(`${params.context} body read failed: ${String(cause)}`),
    }).pipe(
      Effect.catchIf(
        (cause): cause is ProviderNotReadyDeferred =>
          cause instanceof ProviderNotReadyDeferred &&
          cause.diagnostic === undefined,
        (cause) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            Effect.fail(
              new ProviderNotReadyDeferred({
                provider: cause.provider,
                detail: cause.detail,
                ...(cause.cooldown ? { cooldown: cause.cooldown } : {}),
                diagnostic: {
                  status: response.status,
                  retryAfter: response.headers.get("Retry-After"),
                  elapsedMs: Math.max(0, now - startedAt),
                },
              }),
            ),
          ),
      ),
      // Interruption returns only after the body reader is released.
      Effect.ensuring(
        Effect.promise(async () => {
          if (pending)
            await pending.then(
              () => undefined,
              () => undefined,
            );
        }),
      ),
      Effect.timeoutFail({
        duration: Duration.millis(Math.max(0, timeLeftMs)),
        onTimeout: () => timedOut(params.context, policy),
      }),
      Effect.tap((body) =>
        params.receipt === true && typeof body === "string"
          ? Effect.sync(() => retainProviderDocument(response, body))
          : Effect.void,
      ),
    );
  });
}

type ProviderTextParams = ProviderRequestParams & {
  responseError?: (response: Response) => Error;
  onBodyBytes?: (response: Response, bytes: Uint8Array) => void;
};

function readText(
  response: Response,
  signal: AbortSignal,
  observe: ProviderTextParams["onBodyBytes"],
  capture?: ReturnType<typeof verifiedProviderUtf8>,
) {
  if (!observe && !capture) return response.text();
  return response.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    if (!signal.aborted) {
      observe?.(response, bytes);
      if (capture) {
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          // Ordinary text decoding accepts replacement characters. Such a
          // response has no exact UTF-8 receipt.
          return new TextDecoder().decode(bytes);
        }
        capture(bytes, text);
        return text;
      }
    }
    return new TextDecoder().decode(bytes);
  });
}

export function fetchProviderText(
  params: ProviderTextParams,
): Effect.Effect<string, Error> {
  return fetchProviderBody({
    ...params,
    read: (response, signal) => {
      if (!response.ok) {
        const cfRay = response.headers.get("cf-ray")?.trim();
        void response.body?.cancel().catch(() => undefined);
        return Promise.reject(
          params.responseError?.(response) ??
            new Error(
              `${params.context} returned HTTP ${response.status}${cfRay ? ` (cf-ray=${cfRay})` : ""}`,
            ),
        );
      }
      // `text()` takes no signal, so an abort settles the read at once; the
      // request's abort signal then releases the body.
      return new Promise<string>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
        const capture =
          params.receipt === "native-utf8"
            ? verifiedProviderUtf8(response)
            : undefined;
        readText(response, signal, params.onBodyBytes, capture)
          .then(resolve, (cause: unknown) =>
            reject(
              new Error(
                `${params.context} returned an unreadable body: ${String(cause)}`,
              ),
            ),
          )
          .finally(() => signal.removeEventListener("abort", abort));
      });
    },
  });
}

export function fetchProviderJson<A, I, R>(
  params: ProviderTextParams & {
    schema: Schema.Schema<A, I, R>;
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
