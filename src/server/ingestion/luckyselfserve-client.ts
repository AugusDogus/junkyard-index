import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  LUCKYSELFSERVE_AJAX_URL,
  LUCKYSELFSERVE_CATALOG,
} from "./luckyselfserve-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";

export class LuckyselfserveProviderError extends Error {
  readonly tag = "LuckyselfserveProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Lucky's Self Serve ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and retry from the checkpoint.`,
      { cause },
    );
  }
}

// Honor robots.txt Crawl-delay: 10 verbatim on luckyselfserve.com.
export const LUCKYSELFSERVE_REQUEST_GAP_MS = 10_000;
const LUCKYSELFSERVE_REQUEST_TIMEOUT_MS = 20_000;
const LUCKYSELFSERVE_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const LUCKYSELFSERVE_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const serial = Effect.runSync(Effect.makeSemaphore(1));
let nextRequestAt = 0;
export const luckyselfserveRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    Effect.gen(function* () {
      const waitMs = nextRequestAt - Date.now();
      if (waitMs > 0) yield* Effect.sleep(`${waitMs} millis`);
      return yield* request.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            nextRequestAt = Math.max(
              nextRequestAt,
              Date.now() + LUCKYSELFSERVE_REQUEST_GAP_MS,
            );
          }),
        ),
      );
    }),
  );

const TRANSIENT_COOLDOWN = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const;

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 0;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

function isTransientNetworkError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  const msg = `${cause.name} ${cause.message}`;
  return /abort|timeout|timed out|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|fetch failed|network/i.test(
    msg,
  );
}

async function fetchLuckyselfserveAjaxPage(
  page: number,
  signal: AbortSignal,
): Promise<string> {
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new Error(`Invalid Lucky's Self Serve page number: ${String(page)}`);
  }
  const response = await fetch(LUCKYSELFSERVE_AJAX_URL, {
    method: "POST",
    redirect: "manual",
    signal,
    headers: {
      "User-Agent": LUCKYSELFSERVE_USER_AGENT,
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      Accept: "application/json, text/html, */*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: LUCKYSELFSERVE_CATALOG,
      "X-Requested-With": "XMLHttpRequest",
      "Cache-Control": "no-cache",
    },
    body: `action=filter_listing&paged=${page}`,
  });

  if (
    response.status === 429 ||
    response.status === 403 ||
    response.status >= 500
  ) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
    const { diagnostics } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    throw new ProviderNotReadyDeferred({
      provider: "Lucky's Self Serve",
      detail: `admin-ajax page ${page} returned HTTP ${response.status}${diagnostics}.`,
      cooldown: {
        ...TRANSIENT_COOLDOWN,
        delayMs: Math.max(TRANSIENT_COOLDOWN.delayMs, retryAfterMs),
      },
    });
  }

  const contentType = response.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (
    response.status !== 200 ||
    response.redirected ||
    response.headers.has("content-range") ||
    !contentType ||
    (contentType !== "application/json" && contentType !== "text/html")
  ) {
    const { diagnostics, cancelError } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    const failure = new Error(
      `Expected HTTP 200 JSON/HTML at Lucky's Self Serve admin-ajax page ${page}; received HTTP ${response.status} (${contentType ?? "unknown"})${diagnostics}`,
    );
    if (cancelError) {
      throw new AggregateError(
        [failure, cancelError],
        failure.message + "; unread body cancellation also failed",
      );
    }
    throw failure;
  }

  return readIPullUPullResponseText(
    response,
    `Lucky's Self Serve page ${page}`,
    signal,
    LUCKYSELFSERVE_MAX_RESPONSE_BYTES,
  );
}

export function readLuckyselfservePage(
  page: number,
  gate: ProviderRequestGate = luckyselfserveRequestGate,
): Effect.Effect<
  string,
  LuckyselfserveProviderError | ProviderNotReadyDeferred
> {
  return gate(
    Effect.suspend(() => {
      const lifetime = new AbortController();
      const deadline = AbortSignal.timeout(LUCKYSELFSERVE_REQUEST_TIMEOUT_MS);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = fetchLuckyselfserveAjaxPage(
            page,
            AbortSignal.any([lifetime.signal, deadline, interruption]),
          );
          return pending;
        },
        catch: (cause) =>
          cause instanceof ProviderNotReadyDeferred
            ? cause
            : isTransientNetworkError(cause)
              ? new ProviderNotReadyDeferred({
                  provider: "Lucky's Self Serve",
                  detail: `admin-ajax page ${page} transient transport error: ${cause instanceof Error ? cause.message : String(cause)}.`,
                  cooldown: TRANSIENT_COOLDOWN,
                })
              : new LuckyselfserveProviderError(`page ${page}`, cause),
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            lifetime.abort();
            if (pending) {
              await pending.then(
                () => undefined,
                () => undefined,
              );
            }
          }),
        ),
        Effect.timeoutFail({
          duration: `${LUCKYSELFSERVE_REQUEST_TIMEOUT_MS} millis`,
          onTimeout: () =>
            new ProviderNotReadyDeferred({
              provider: "Lucky's Self Serve",
              detail: `admin-ajax page ${page} exceeded the 20-second request deadline.`,
              cooldown: TRANSIENT_COOLDOWN,
            }),
        }),
      );
    }),
  );
}
