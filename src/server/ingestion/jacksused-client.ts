import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { jacksusedPageUrl } from "./jacksused-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";

export class JacksusedProviderError extends Error {
  readonly tag = "JacksusedProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Jack's Used Auto Parts ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and retry from the checkpoint.`,
      { cause },
    );
  }
}

export const JACKSUSED_REQUEST_GAP_MS = 1_200;
const JACKSUSED_REQUEST_TIMEOUT_MS = 25_000;
const JACKSUSED_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const JACKSUSED_USER_AGENT = "JunkyardIndex/1.0";

const serial = Effect.runSync(Effect.makeSemaphore(1));
let nextRequestAt = 0;
export const jacksusedRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    Effect.gen(function* () {
      const waitMs = nextRequestAt - Date.now();
      if (waitMs > 0) yield* Effect.sleep(`${waitMs} millis`);
      return yield* request.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            nextRequestAt = Math.max(
              nextRequestAt,
              Date.now() + JACKSUSED_REQUEST_GAP_MS,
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

async function fetchJacksusedPage(
  page: number,
  signal: AbortSignal,
): Promise<string> {
  const url = jacksusedPageUrl(page);
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: {
      "User-Agent": JACKSUSED_USER_AGENT,
      Accept: "application/json",
      "Accept-Language": "en-US,en;q=0.9",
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
      provider: "Jack's Used Auto Parts",
      detail: `public-vehicles page ${page} returned HTTP ${response.status}${diagnostics}.`,
      cooldown: {
        ...TRANSIENT_COOLDOWN,
        delayMs: Math.max(TRANSIENT_COOLDOWN.delayMs, retryAfterMs),
      },
    });
  }

  if (response.status !== 200) {
    throw new Error(
      `Jack's Used Auto Parts page ${page} returned HTTP ${response.status} instead of 200`,
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!/application\/json/i.test(contentType)) {
    throw new Error(
      `Jack's Used Auto Parts page ${page} returned unexpected content-type ${contentType || "missing"}`,
    );
  }

  return readIPullUPullResponseText(
    response,
    `Jack's Used Auto Parts page ${page}`,
    signal,
    JACKSUSED_MAX_RESPONSE_BYTES,
  );
}

export function readJacksusedPage(
  page: number,
  gate: ProviderRequestGate = jacksusedRequestGate,
): Effect.Effect<string, JacksusedProviderError | ProviderNotReadyDeferred> {
  return gate(
    Effect.tryPromise({
      try: (signal) =>
        fetchJacksusedPage(
          page,
          AbortSignal.any([
            signal,
            AbortSignal.timeout(JACKSUSED_REQUEST_TIMEOUT_MS),
          ]),
        ),
      catch: (cause) => {
        if (cause instanceof ProviderNotReadyDeferred) return cause;
        if (isTransientNetworkError(cause)) {
          return new ProviderNotReadyDeferred({
            provider: "Jack's Used Auto Parts",
            detail: `public-vehicles page ${page} failed transiently: ${cause instanceof Error ? cause.message : String(cause)}.`,
            cooldown: TRANSIENT_COOLDOWN,
          });
        }
        return new JacksusedProviderError(`fetch page ${page}`, cause);
      },
    }),
  );
}
