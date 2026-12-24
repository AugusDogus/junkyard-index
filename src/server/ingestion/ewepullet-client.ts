import { Effect } from "effect";
import { ewepulletInventoryPageUrl } from "./ewepullet-yard-metadata";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";

export class EwepulletProviderError extends Error {
  readonly tag = "EwepulletProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Nordstrom's Ewe Pullet ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and retry from the checkpoint.`,
      { cause },
    );
  }
}

export const EWEPULLET_REQUEST_GAP_MS = 1_500;
const EWEPULLET_REQUEST_TIMEOUT_MS = 25_000;
const EWEPULLET_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const serial = Effect.runSync(Effect.makeSemaphore(1));
export const ewepulletRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(
      Effect.ensuring(Effect.sleep(`${EWEPULLET_REQUEST_GAP_MS} millis`)),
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

async function fetchEwepulletInventoryPage(
  page: number,
  signal: AbortSignal,
): Promise<string> {
  const url = ewepulletInventoryPageUrl(page);
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: {
      "User-Agent": "JunkyardIndex/1.0",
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
    const { diagnostics } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    throw new ProviderNotReadyDeferred({
      provider: "Nordstrom's Ewe Pullet",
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
    contentType !== "text/html"
  ) {
    const { diagnostics, cancelError } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    const failure = new Error(
      `Expected HTTP 200 text/html at Nordstrom's Ewe Pullet page ${page}; received HTTP ${response.status} (${contentType ?? "unknown"})${diagnostics}`,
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
    `Nordstrom's Ewe Pullet inventory page ${page}`,
    signal,
    EWEPULLET_MAX_RESPONSE_BYTES,
  );
}

export function readEwepulletInventoryPage(
  page: number,
  gate: ProviderRequestGate = ewepulletRequestGate,
): Effect.Effect<string, EwepulletProviderError | ProviderNotReadyDeferred> {
  return gate(
    Effect.suspend(() => {
      const lifetime = new AbortController();
      const deadline = AbortSignal.timeout(EWEPULLET_REQUEST_TIMEOUT_MS);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = fetchEwepulletInventoryPage(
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
                  provider: "Nordstrom's Ewe Pullet",
                  detail: `inventory page ${page} transient transport error: ${cause instanceof Error ? cause.message : String(cause)}.`,
                  cooldown: TRANSIENT_COOLDOWN,
                })
              : new EwepulletProviderError(`page ${page}`, cause),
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
