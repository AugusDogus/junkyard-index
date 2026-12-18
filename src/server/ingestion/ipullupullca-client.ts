import { Effect } from "effect";
import { hasHttpPaginationLink } from "./provider-http-pagination";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import {
  IPULLUPULLCA_CATALOG,
  IPULLUPULLCA_INVENTORY_ENDPOINT,
  IPULLUPULLCA_ORIGIN,
  ipullupullcaMakeBody,
} from "./ipullupullca-yard-metadata";

export class IPullUPullCaProviderError extends Error {
  readonly tag = "IPullUPullCaProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `iPull-uPull Canada ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and resume from the last validated checkpoint.`,
      { cause },
    );
  }
}

const serial = Effect.runSync(Effect.makeSemaphore(1));
// ipullupullcanada.ca/robots.txt specifies Crawl-delay: 10.
export const ipullupullcaRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("10100 millis"))),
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

async function fetchText(
  requestUrl: string,
  init: RequestInit,
  label: string,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch(requestUrl, {
    ...init,
    redirect: "manual",
    signal,
  });
  if (
    response.status === 429 ||
    response.status === 403 ||
    response.status >= 500
  ) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cleanup errors when deferring an upstream refusal.
    }
    throw new ProviderNotReadyDeferred({
      provider: "iPull-uPull Canada",
      detail: `${label} returned HTTP ${response.status}.`,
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
    (response.url && response.url !== requestUrl) ||
    response.headers.has("content-range") ||
    hasHttpPaginationLink(response.headers) ||
    contentType !== "text/html"
  ) {
    const failure = new Error(
      `Expected complete owned HTTP200 text/html at ${label}; received HTTP${response.status}`,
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
    "iPull-uPull Canada " + label,
    signal,
    4 * 1024 * 1024,
  );
}

function runGuardedRequest(
  operation: string,
  run: (signal: AbortSignal) => Promise<string>,
  gate: ProviderRequestGate,
): Effect.Effect<string, IPullUPullCaProviderError | ProviderNotReadyDeferred> {
  return gate(
    Effect.suspend(() => {
      const lifetime = new AbortController();
      const deadline = AbortSignal.timeout(20_000);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = run(
            AbortSignal.any([lifetime.signal, deadline, interruption]),
          );
          return pending;
        },
        catch: (cause) =>
          cause instanceof ProviderNotReadyDeferred
            ? cause
            : new IPullUPullCaProviderError(operation, cause),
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
              provider: "iPull-uPull Canada",
              detail: `${operation} exceeded the 20-second request and body deadline.`,
              cooldown: TRANSIENT_COOLDOWN,
            }),
        }),
      );
    }),
  );
}

/** Reads the public Edmonton inventory directory page (GET). */
export function readIPullUPullCaDirectory(
  gate: ProviderRequestGate = ipullupullcaRequestGate,
) {
  return runGuardedRequest(
    "directory " + IPULLUPULLCA_CATALOG,
    (signal) =>
      fetchText(
        IPULLUPULLCA_CATALOG,
        {
          method: "GET",
          headers: {
            "User-Agent": "Mozilla/5.0",
            "Cache-Control": "no-cache",
            Accept: "text/html",
          },
        },
        IPULLUPULLCA_CATALOG,
        signal,
      ),
    gate,
  );
}

/** Reads one make partition from the public Edmonton AJAX table endpoint (POST). */
export function readIPullUPullCaMakePage(
  make: string,
  gate: ProviderRequestGate = ipullupullcaRequestGate,
) {
  return Effect.suspend(() => {
    let body: string;
    try {
      body = ipullupullcaMakeBody(make);
    } catch (cause) {
      return Effect.fail(new IPullUPullCaProviderError("make " + make, cause));
    }
    const target = new URL(IPULLUPULLCA_INVENTORY_ENDPOINT);
    if (target.origin !== IPULLUPULLCA_ORIGIN)
      return Effect.fail(
        new IPullUPullCaProviderError(
          "destination",
          "Endpoint is outside ipullupullcanada.ca",
        ),
      );
    target.searchParams.set("json", String(Date.now()));
    const requestUrl = target.href;
    return runGuardedRequest(
      "make " + make,
      (signal) =>
        fetchText(
          requestUrl,
          {
            method: "POST",
            headers: {
              "User-Agent": "Mozilla/5.0",
              "Content-Type": "application/x-www-form-urlencoded",
              Referer: IPULLUPULLCA_CATALOG,
              Accept: "text/html",
            },
            body,
          },
          `${IPULLUPULLCA_INVENTORY_ENDPOINT} (${make})`,
          signal,
        ),
      gate,
    );
  });
}
