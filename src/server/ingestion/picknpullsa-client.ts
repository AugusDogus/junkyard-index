import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  PICKNPULLSA_CATALOG,
  picknpullsaPageUrl,
} from "./picknpullsa-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";

export class PicknpullsaProviderError extends Error {
  readonly tag = "PicknpullsaProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Pick-N-Pull San Antonio ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and retry from the checkpoint.`,
      { cause },
    );
  }
}

export const PICKNPULLSA_REQUEST_GAP_MS = 250;
const PICKNPULLSA_REQUEST_TIMEOUT_MS = 20_000;
const PICKNPULLSA_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const serial = Effect.runSync(Effect.makeSemaphore(1));
export const picknpullsaRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(
      Effect.ensuring(Effect.sleep(`${PICKNPULLSA_REQUEST_GAP_MS} millis`)),
    ),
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

async function fetchPicknpullsaInventoryPage(
  page: number,
  signal: AbortSignal,
): Promise<string> {
  const url = picknpullsaPageUrl(page);
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; JunkyardIndexBot/1.0)",
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      Referer: PICKNPULLSA_CATALOG,
      "Cache-Control": "no-cache",
    },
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
      provider: "Pick-N-Pull San Antonio",
      detail: `inventory page ${page} returned HTTP ${response.status}${diagnostics}.`,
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
    contentType !== "text/html"
  ) {
    const { diagnostics, cancelError } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    const failure = new Error(
      `Expected HTTP 200 HTML at Pick-N-Pull San Antonio page ${page}; received HTTP ${response.status} (${contentType ?? "unknown"})${diagnostics}`,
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
    `Pick-N-Pull San Antonio page ${page}`,
    signal,
    PICKNPULLSA_MAX_RESPONSE_BYTES,
  );
}

export function readPicknpullsaPage(
  page: number,
  gate: ProviderRequestGate = picknpullsaRequestGate,
): Effect.Effect<string, PicknpullsaProviderError | ProviderNotReadyDeferred> {
  return gate(
    Effect.suspend(() => {
      const lifetime = new AbortController();
      const deadline = AbortSignal.timeout(PICKNPULLSA_REQUEST_TIMEOUT_MS);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = fetchPicknpullsaInventoryPage(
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
                  provider: "Pick-N-Pull San Antonio",
                  detail: `inventory page ${page} transient transport error: ${cause instanceof Error ? cause.message : String(cause)}.`,
                  cooldown: TRANSIENT_COOLDOWN,
                })
              : new PicknpullsaProviderError(`page ${page}`, cause),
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
          duration: `${PICKNPULLSA_REQUEST_TIMEOUT_MS} millis`,
          onTimeout: () =>
            new ProviderNotReadyDeferred({
              provider: "Pick-N-Pull San Antonio",
              detail: `inventory page ${page} exceeded the 20-second request deadline.`,
              cooldown: TRANSIENT_COOLDOWN,
            }),
        }),
      );
    }),
  );
}
