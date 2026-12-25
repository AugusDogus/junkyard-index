import { Effect } from "effect";
import { CFPICKANDPAY_CATALOG } from "./cfpickandpay-yard-metadata";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { hasHttpPaginationLink } from "./provider-http-pagination";

export class CfpickandpayProviderError extends Error {
  readonly tag = "CfpickandpayProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Central Florida Pick & Pay ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and retry from the pending checkpoint.`,
      { cause },
    );
  }
}

const serial = Effect.runSync(Effect.makeSemaphore(1));
export const cfpickandpayRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("1500 millis"))),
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

async function fetchInventoryHtml(signal: AbortSignal): Promise<string> {
  const response = await fetch(CFPICKANDPAY_CATALOG, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: {
      // centralfloridapickandpay.com resets connections for bot UA strings; Mozilla/5.0 returns HTTP 200 consistently.
      "User-Agent": "Mozilla/5.0",
      "Cache-Control": "no-cache",
      Accept: "text/html",
    },
  });

  if (
    response.status === 429 ||
    response.status === 403 ||
    response.status >= 500
  ) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
    const cfRay = response.headers.get("cf-ray")?.trim();
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cleanup errors when deferring an upstream refusal.
    }
    throw new ProviderNotReadyDeferred({
      provider: "Central Florida Pick & Pay",
      detail: `${CFPICKANDPAY_CATALOG} returned HTTP ${response.status}${cfRay ? ` (cf-ray=${cfRay})` : ""}.`,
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
    hasHttpPaginationLink(response.headers) ||
    contentType !== "text/html"
  ) {
    const failure = new Error(
      `Expected complete HTTP200 (text/html) at ${CFPICKANDPAY_CATALOG}; received HTTP${response.status} (${contentType ?? "unknown"})`,
    );
    try {
      await response.body?.cancel();
    } catch (cleanup) {
      throw new AggregateError(
        [failure, cleanup],
        failure.message + "; unread body cancellation also failed",
      );
    }
    throw failure;
  }

  return readIPullUPullResponseText(
    response,
    "Central Florida Pick & Pay inventory page",
    signal,
    4 * 1024 * 1024,
  );
}

export function readCfpickandpayInventoryPage(
  gate: ProviderRequestGate = cfpickandpayRequestGate,
): Effect.Effect<string, CfpickandpayProviderError | ProviderNotReadyDeferred> {
  const operation = "inventory page " + CFPICKANDPAY_CATALOG;
  return gate(
    Effect.suspend(() => {
      const lifetime = new AbortController();
      const deadline = AbortSignal.timeout(20_000);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = fetchInventoryHtml(
            AbortSignal.any([lifetime.signal, deadline, interruption]),
          );
          return pending;
        },
        catch: (cause) =>
          cause instanceof ProviderNotReadyDeferred
            ? cause
            : new CfpickandpayProviderError(operation, cause),
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            lifetime.abort();
            if (pending)
              await pending.then(
                () => undefined,
                () => undefined,
              );
          }),
        ),
        Effect.timeoutFail({
          duration: "20 seconds",
          onTimeout: () =>
            new ProviderNotReadyDeferred({
              provider: "Central Florida Pick & Pay",
              detail: `${operation} exceeded the 20-second request and body deadline.`,
              cooldown: TRANSIENT_COOLDOWN,
            }),
        }),
      );
    }),
  );
}
