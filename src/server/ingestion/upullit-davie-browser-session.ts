import { observeCrawlPage } from "./crawl-browser-observer";
import type { Browser, Page } from "playwright-core";
import { Effect, Schema, Scope } from "effect";
import {
  DocumentTransport,
  type BrowserSessionLifecycle,
} from "./document-transport";
import { BrowserSessionError } from "./errors";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
  type ProviderCapacityDeferred,
  type ProviderChunkDeferral,
  type ProviderTurnDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import { parseRetryAfterMs } from "./provider-http-client";
import {
  UPULLIT_DAVIE_ORIGIN,
  type UpullitDaviePage,
  UpullitDaviePageSchema,
} from "./upullit-davie-client";
import { recordCapturedPage } from "./page-recorder";

const CDP_CONNECT_TIMEOUT_MS = 45_000;
const BROWSER_REQUEST_TIMEOUT_MS = 30_000;
const PAGE_MAX_ATTEMPTS = 5;
const PAGE_BASE_RETRY_DELAY_MS = 1_000;
const PAGE_MAX_IN_PLACE_RETRY_DELAY_MS = 15_000;
const UPULLIT_DAVIE_REFUSAL_COOLDOWN = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 30 * 60_000,
} as const;

export interface UpullitDavieBrowserSession {
  fetchPage(
    pageNumber: number,
  ): Effect.Effect<
    UpullitDaviePage,
    BrowserSessionError | ProviderChunkDeferral
  >;
}

export type UpullitDavieInPageFetchResult =
  | { readonly ok: true; readonly body: unknown; readonly status?: number; readonly finalUrl?: string; readonly headers?: ReadonlyArray<readonly [string, string]> }
  | { readonly ok: false; readonly status: number; readonly retryAfter: string | null; readonly errorMessage?: string; readonly finalUrl?: string; readonly headers?: ReadonlyArray<readonly [string, string]> };

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/** One session for the enclosing scope from `sessions` (the provider
 * `BROWSER_PROVIDERS` chooses), opened under its session lease. The browser
 * disconnects and the session stops before the lease is released, also when
 * opening fails. A busy lease or plan defers the chunk. */
export function acquireUpullitDavieSession(
  sessions: BrowserSessionLifecycle,
): Effect.Effect<
  UpullitDavieBrowserSession,
  BrowserSessionError | ProviderTurnDeferred | ProviderCapacityDeferred,
  Scope.Scope
> {
  return Effect.gen(function* () {
    const session = yield* DocumentTransport.acquireSession(sessions);
    const browser = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const { chromium } = await import("playwright-core");
          return chromium.connectOverCDP(session.wsEndpoint, {
            timeout: CDP_CONNECT_TIMEOUT_MS,
          });
        },
        catch: (cause) => new BrowserSessionError({ phase: "open", cause }),
      }),
      (connected) =>
        Effect.promise(() => connected.close().catch(() => undefined)),
    );
    const page = yield* openInventory(browser).pipe(
      Effect.mapError(
        (cause) => new BrowserSessionError({ phase: "open", cause }),
      ),
    );
    return {
      fetchPage: (pageNumber) =>
        fetchUpullitDaviePageFromEvaluator(pageNumber, (params) =>
          page.evaluate(
            async ({
              requestedPage,
              timeoutMs,
              maxAttempts,
              baseDelayMs,
              maxInPlaceDelayMs,
            }) => {
              let lastStatus = 0;
              let lastRetryAfter: string | null = null;
              let lastErrorMessage: string | undefined;
              for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
                const controller = new AbortController();
                const timeoutId = setTimeout(
                  () =>
                    controller.abort(
                      new Error(
                        `U Pull It Davie inventory request timed out after ${timeoutMs}ms`,
                      ),
                    ),
                  timeoutMs,
                );
                let retryDelayMs = Math.min(
                  maxInPlaceDelayMs,
                  baseDelayMs * 2 ** (attempt - 1),
                );
                try {
                  const response = await fetch(
                    `/api/inventory/search?page=${encodeURIComponent(String(requestedPage))}`,
                    {
                      cache: "no-store",
                      headers: { Accept: "application/json" },
                      signal: controller.signal,
                    },
                  );
                  const headers: [string, string][] = [];
                  response.headers.forEach((v, k) => headers.push([k, v]));
                  if (response.ok) {
                    const body: unknown = await response.json();
                    return { ok: true as const, body, status: response.status, finalUrl: response.url, headers };
                  }
                  lastStatus = response.status;
                  lastRetryAfter = response.headers.get("retry-after");
                  lastErrorMessage = undefined;
                  const retryableStatus =
                    response.status === 429 || response.status >= 500;
                  if (!retryableStatus || attempt >= maxAttempts) {
                    return {
                      ok: false as const,
                      status: response.status,
                      retryAfter: lastRetryAfter,
                    };
                  }
                  if (lastRetryAfter !== null) {
                    const numericSeconds = Number(lastRetryAfter.trim());
                    if (Number.isFinite(numericSeconds) && numericSeconds > 0) {
                      const headerMs = Math.ceil(numericSeconds * 1_000);
                      if (headerMs > maxInPlaceDelayMs) {
                        return {
                          ok: false as const,
                          status: response.status,
                          retryAfter: lastRetryAfter,
                        };
                      }
                      retryDelayMs = Math.max(retryDelayMs, headerMs);
                    }
                  }
                } catch (cause) {
                  lastStatus = 0;
                  lastRetryAfter = null;
                  lastErrorMessage =
                    cause instanceof Error ? cause.message : String(cause);
                  if (attempt >= maxAttempts) {
                    return {
                      ok: false as const,
                      status: 0,
                      retryAfter: null,
                      errorMessage: lastErrorMessage,
                    };
                  }
                } finally {
                  clearTimeout(timeoutId);
                }
                await new Promise((resolve) =>
                  setTimeout(resolve, retryDelayMs),
                );
              }
              return {
                ok: false as const,
                status: lastStatus,
                retryAfter: lastRetryAfter,
                ...(lastErrorMessage !== undefined
                  ? { errorMessage: lastErrorMessage }
                  : {}),
              };
            },
            params,
          ),
        ),
    };
  });
}

function openInventory(browser: Browser): Effect.Effect<Page, Error> {
  return Effect.gen(function* () {
    const context =
      browser.contexts()[0] ??
      (yield* Effect.tryPromise({
        try: () => browser.newContext(),
        catch: toError,
      }));
    const page =
      context.pages()[0] ??
      (yield* Effect.tryPromise({
        try: () => context.newPage(),
        catch: toError,
      }));
    yield* Effect.tryPromise({
      try: () => observeCrawlPage(page),
      catch: toError,
    });
    yield* Effect.tryPromise({
      try: () =>
        page.goto(`${UPULLIT_DAVIE_ORIGIN}/inventory`, {
          waitUntil: "networkidle",
          timeout: 60_000,
        }),
      catch: toError,
    });
    return page;
  });
}

export function fetchUpullitDaviePageFromEvaluator(
  pageNumber: number,
  evaluate: (params: {
    requestedPage: number;
    timeoutMs: number;
    maxAttempts: number;
    baseDelayMs: number;
    maxInPlaceDelayMs: number;
  }) => Promise<UpullitDavieInPageFetchResult>,
): Effect.Effect<
  UpullitDaviePage,
  BrowserSessionError | ProviderChunkDeferral
> {
  return Effect.gen(function* () {
    const result = yield* Effect.tryPromise(() =>
      evaluate({
        requestedPage: pageNumber,
        timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
        maxAttempts: PAGE_MAX_ATTEMPTS,
        baseDelayMs: PAGE_BASE_RETRY_DELAY_MS,
        maxInPlaceDelayMs: PAGE_MAX_IN_PLACE_RETRY_DELAY_MS,
      }),
    );

    const pageUrl = `${UPULLIT_DAVIE_ORIGIN}/api/inventory/search?page=${encodeURIComponent(String(pageNumber))}`;
    if (!result.ok) {
      if (result.status > 0) recordCapturedPage({ transport: "browser", url: pageUrl, finalUrl: result.finalUrl, status: result.status, headers: result.headers, body: null });
      if (result.status === 429 || result.status >= 500) {
        const parsedRetryAfter = parseRetryAfterMs(
          result.retryAfter,
          Date.now(),
        );
        const retryAfterMs = parsedRetryAfter > 0 ? parsedRetryAfter : null;
        return yield* Effect.fail(
          new ProviderRefusedDeferred({
            failure: new ProviderFailure({
              context: `U Pull It Davie inventory page ${pageNumber}`,
              fault:
                result.status === 429
                  ? { kind: "rate-limited", status: 429, retryAfterMs }
                  : {
                      kind: "origin-unavailable",
                      status: result.status,
                      retryAfterMs,
                    },
            }),
            cooldown: UPULLIT_DAVIE_REFUSAL_COOLDOWN,
          }),
        );
      }
      return yield* Effect.fail(
        new Error(
          result.errorMessage ??
            `U Pull It Davie inventory page ${pageNumber} returned HTTP ${result.status}`,
        ),
      );
    }

    recordCapturedPage({ transport: "browser", url: pageUrl, finalUrl: result.finalUrl, status: result.status ?? 200, headers: result.headers ?? [["content-type", "application/json"]], body: JSON.stringify(result.body) });

    return yield* Schema.decodeUnknown(UpullitDaviePageSchema)(
      result.body,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new Error(
            `U Pull It Davie inventory page ${pageNumber} returned invalid JSON: ${cause.message}`,
          ),
      ),
    );
  }).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new BrowserSessionError({ phase: "fetch", cause }),
    ),
  );
}
