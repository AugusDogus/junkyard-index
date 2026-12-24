import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { parseLomocaRestNonce } from "./lomoca-parser";
import {
  LOMOCA_TRUCKS_URL,
  lomocaSearchPageUrl,
} from "./lomoca-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";

export class LomocaProviderError extends Error {
  readonly tag = "LomocaProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Lomoca Heavy Truck Parts ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and retry from the checkpoint.`,
      { cause },
    );
  }
}

export const LOMOCA_REQUEST_GAP_MS = 1_500;
const LOMOCA_REQUEST_TIMEOUT_MS = 25_000;
const LOMOCA_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const LOMOCA_USER_AGENT = "JunkyardIndex/1.0";

const serial = Effect.runSync(Effect.makeSemaphore(1));
let nextRequestAt = 0;
export const lomocaRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    Effect.gen(function* () {
      const waitMs = nextRequestAt - Date.now();
      if (waitMs > 0) yield* Effect.sleep(`${waitMs} millis`);
      return yield* request.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            nextRequestAt = Math.max(
              nextRequestAt,
              Date.now() + LOMOCA_REQUEST_GAP_MS,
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

async function fetchLomocaRestNonce(signal: AbortSignal): Promise<string> {
  const response = await fetch(LOMOCA_TRUCKS_URL, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: {
      "User-Agent": LOMOCA_USER_AGENT,
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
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
      provider: "Lomoca Heavy Truck Parts",
      detail: `public /trucks/ page returned HTTP ${response.status}${diagnostics}.`,
      cooldown: {
        ...TRANSIENT_COOLDOWN,
        delayMs: Math.max(TRANSIENT_COOLDOWN.delayMs, retryAfterMs),
      },
    });
  }

  if (response.status !== 200) {
    throw new Error(
      `Lomoca /trucks/ page returned HTTP ${response.status} instead of 200`,
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/i.test(contentType)) {
    throw new Error(
      `Lomoca /trucks/ page returned unexpected content-type ${contentType || "missing"}`,
    );
  }

  const html = await readIPullUPullResponseText(
    response,
    "Lomoca /trucks/ page",
    signal,
    LOMOCA_MAX_RESPONSE_BYTES,
  );
  return parseLomocaRestNonce(html);
}

async function fetchLomocaSearchPage(
  page: number,
  nonce: string,
  signal: AbortSignal,
): Promise<string> {
  const url = lomocaSearchPageUrl(page);
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: {
      "User-Agent": LOMOCA_USER_AGENT,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: LOMOCA_TRUCKS_URL,
      "X-WP-Nonce": nonce,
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
      provider: "Lomoca Heavy Truck Parts",
      detail: `search page ${page} returned HTTP ${response.status}${diagnostics}.`,
      cooldown: {
        ...TRANSIENT_COOLDOWN,
        delayMs: Math.max(TRANSIENT_COOLDOWN.delayMs, retryAfterMs),
      },
    });
  }

  if (response.status !== 200) {
    throw new Error(
      `Lomoca search page ${page} returned HTTP ${response.status} instead of 200`,
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!/application\/json/i.test(contentType)) {
    throw new Error(
      `Lomoca search page ${page} returned unexpected content-type ${contentType || "missing"}`,
    );
  }

  return readIPullUPullResponseText(
    response,
    `Lomoca search page ${page}`,
    signal,
    LOMOCA_MAX_RESPONSE_BYTES,
  );
}

export function readLomocaRestNonce(
  gate: ProviderRequestGate = lomocaRequestGate,
): Effect.Effect<string, LomocaProviderError | ProviderNotReadyDeferred> {
  return gate(
    Effect.tryPromise({
      try: (signal) =>
        fetchLomocaRestNonce(
          AbortSignal.any([
            signal,
            AbortSignal.timeout(LOMOCA_REQUEST_TIMEOUT_MS),
          ]),
        ),
      catch: (cause) => {
        if (cause instanceof ProviderNotReadyDeferred) return cause;
        if (isTransientNetworkError(cause)) {
          return new ProviderNotReadyDeferred({
            provider: "Lomoca Heavy Truck Parts",
            detail: `public /trucks/ page failed transiently: ${cause instanceof Error ? cause.message : String(cause)}.`,
            cooldown: TRANSIENT_COOLDOWN,
          });
        }
        return new LomocaProviderError("fetch restNonce", cause);
      },
    }),
  );
}

export function readLomocaSearchPage(
  page: number,
  nonce: string,
  gate: ProviderRequestGate = lomocaRequestGate,
): Effect.Effect<string, LomocaProviderError | ProviderNotReadyDeferred> {
  return gate(
    Effect.tryPromise({
      try: (signal) =>
        fetchLomocaSearchPage(
          page,
          nonce,
          AbortSignal.any([
            signal,
            AbortSignal.timeout(LOMOCA_REQUEST_TIMEOUT_MS),
          ]),
        ),
      catch: (cause) => {
        if (cause instanceof ProviderNotReadyDeferred) return cause;
        if (isTransientNetworkError(cause)) {
          return new ProviderNotReadyDeferred({
            provider: "Lomoca Heavy Truck Parts",
            detail: `search page ${page} failed transiently: ${cause instanceof Error ? cause.message : String(cause)}.`,
            cooldown: TRANSIENT_COOLDOWN,
          });
        }
        return new LomocaProviderError(`fetch search page ${page}`, cause);
      },
    }),
  );
}
