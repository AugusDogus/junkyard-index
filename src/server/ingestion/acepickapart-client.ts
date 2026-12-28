import { Effect } from "effect";
import {
  ACEPICKAPART_INVENTORY_URL,
  acepickapartMakeUrl,
} from "./acepickapart-yard-metadata";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";

export class AcepickapartProviderError extends Error {
  readonly tag = "AcepickapartProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Ace Pick-A-Part ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and retry from the checkpoint.`,
      { cause },
    );
  }
}

export const ACEPICKAPART_REQUEST_GAP_MS = 350;
const ACEPICKAPART_REQUEST_TIMEOUT_MS = 25_000;
const ACEPICKAPART_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const ACEPICKAPART_USER_AGENT = "JunkyardIndex/1.0";

/**
 * Per-chunk sequential request pacing without any cross-request Semaphore or
 * shared isolate wait (Cloudflare Workers forbids waiting on another request's
 * in-flight I/O or lock).
 */
export function createAcepickapartRequestGate(
  gapMs = ACEPICKAPART_REQUEST_GAP_MS,
): ProviderRequestGate {
  let nextRequestAt = 0;
  return (request) =>
    Effect.gen(function* () {
      const waitMs = nextRequestAt - Date.now();
      if (waitMs > 0) yield* Effect.sleep(`${waitMs} millis`);
      return yield* request.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            nextRequestAt = Math.max(nextRequestAt, Date.now() + gapMs);
          }),
        ),
      );
    });
}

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

async function fetchAcepickapartHtml(
  url: string,
  method: "GET" | "POST",
  label: string,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch(url, {
    method,
    redirect: "manual",
    signal,
    headers: {
      "User-Agent": ACEPICKAPART_USER_AGENT,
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
      provider: "Ace Pick-A-Part",
      detail: `${label} returned HTTP ${response.status}${diagnostics}.`,
      cooldown: {
        ...TRANSIENT_COOLDOWN,
        delayMs: Math.max(TRANSIENT_COOLDOWN.delayMs, retryAfterMs),
      },
    });
  }

  if (response.status !== 200) {
    throw new Error(
      `Ace Pick-A-Part ${label} returned HTTP ${response.status} instead of 200`,
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/i.test(contentType)) {
    throw new Error(
      `Ace Pick-A-Part ${label} returned unexpected content-type ${contentType || "missing"}`,
    );
  }

  return readIPullUPullResponseText(
    response,
    `Ace Pick-A-Part ${label}`,
    signal,
    ACEPICKAPART_MAX_RESPONSE_BYTES,
  );
}

function readAcepickapartDocument(
  url: string,
  method: "GET" | "POST",
  label: string,
  gate: ProviderRequestGate,
): Effect.Effect<string, AcepickapartProviderError | ProviderNotReadyDeferred> {
  return gate(
    Effect.tryPromise({
      try: (signal) =>
        fetchAcepickapartHtml(
          url,
          method,
          label,
          AbortSignal.any([
            signal,
            AbortSignal.timeout(ACEPICKAPART_REQUEST_TIMEOUT_MS),
          ]),
        ),
      catch: (cause) => {
        if (cause instanceof ProviderNotReadyDeferred) return cause;
        if (isTransientNetworkError(cause)) {
          return new ProviderNotReadyDeferred({
            provider: "Ace Pick-A-Part",
            detail: `${label} failed transiently: ${cause instanceof Error ? cause.message : String(cause)}`,
            cooldown: TRANSIENT_COOLDOWN,
          });
        }
        return new AcepickapartProviderError(label, cause);
      },
    }),
  );
}

export function readAcepickapartMakesPage(
  gate: ProviderRequestGate,
): Effect.Effect<string, AcepickapartProviderError | ProviderNotReadyDeferred> {
  return readAcepickapartDocument(
    ACEPICKAPART_INVENTORY_URL,
    "GET",
    "makes page",
    gate,
  );
}

export function readAcepickapartMakeTable(
  make: string,
  gate: ProviderRequestGate,
): Effect.Effect<string, AcepickapartProviderError | ProviderNotReadyDeferred> {
  return readAcepickapartDocument(
    acepickapartMakeUrl(make),
    "POST",
    `make ${make} table`,
    gate,
  );
}
