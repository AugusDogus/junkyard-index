import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { jandjProductsPageUrl } from "./jandj-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";

export class JandjProviderError extends Error {
  readonly tag = "JandjProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `J & J Auto Wrecking ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and retry from the checkpoint.`,
      { cause },
    );
  }
}

// 5 s spacing keeps 15-page Worker chunks (~85 s) under Shopify's storefront
// rate-limit window while finishing the full ~90-page catalog in ~6-8 ticks.
export const JANDJ_REQUEST_GAP_MS = 5_000;
const JANDJ_REQUEST_TIMEOUT_MS = 25_000;
const JANDJ_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const serial = Effect.runSync(Effect.makeSemaphore(1));
export const jandjRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(
      Effect.ensuring(Effect.sleep(`${JANDJ_REQUEST_GAP_MS} millis`)),
    ),
  );

const TRANSIENT_COOLDOWN = {
  delayMs: 65_000,
  doubling: true,
  limitMs: 30 * 60_000,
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

async function fetchJandjProductsPage(
  page: number,
  signal: AbortSignal,
): Promise<string> {
  const url = jandjProductsPageUrl(page);
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: {
      "User-Agent": "JunkyardIndex/1.0",
      Accept: "application/json",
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
      provider: "J & J Auto Wrecking",
      detail: `products page ${page} returned HTTP ${response.status}${diagnostics}.`,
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
    contentType !== "application/json"
  ) {
    const { diagnostics, cancelError } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    const failure = new Error(
      `Expected HTTP 200 JSON at J & J Auto Wrecking page ${page}; received HTTP ${response.status} (${contentType ?? "unknown"})${diagnostics}`,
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
    `J & J Auto Wrecking page ${page}`,
    signal,
    JANDJ_MAX_RESPONSE_BYTES,
  );
}

export function readJandjProductsPage(
  page: number,
  gate: ProviderRequestGate = jandjRequestGate,
): Effect.Effect<string, JandjProviderError | ProviderNotReadyDeferred> {
  return gate(
    Effect.suspend(() => {
      const lifetime = new AbortController();
      const deadline = AbortSignal.timeout(JANDJ_REQUEST_TIMEOUT_MS);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = fetchJandjProductsPage(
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
                  provider: "J & J Auto Wrecking",
                  detail: `products page ${page} transient transport error: ${cause instanceof Error ? cause.message : String(cause)}.`,
                  cooldown: TRANSIENT_COOLDOWN,
                })
              : new JandjProviderError(`page ${page}`, cause),
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            lifetime.abort();
            try {
              await pending;
            } catch {
              // ignore aborted/rejected promise during cleanup
            }
          }),
        ),
      );
    }),
  );
}
