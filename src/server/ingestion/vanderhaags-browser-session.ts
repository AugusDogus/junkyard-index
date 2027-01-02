import { isTransientOriginStatus, singleTransientResend } from "./transient-status";
import { observeCrawlPage } from "./crawl-browser-observer";
import { Data, Effect } from "effect";
import {
  DocumentTransport,
  type BrowserSessionLifecycle,
} from "./document-transport";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import {
  VANDERHAAGS_CATALOG_PATH,
  VANDERHAAGS_ORIGIN,
} from "./vanderhaags-catalog";
import { recordCapturedPage } from "./page-recorder";

/** Since December 8, 2026 the site's AWS WAF answers HTTP 403 to every
 * Linux Chrome user agent, including Kernel's default, and serves Windows and
 * Mac Chrome. Set over CDP because Kernel's browser already has a context,
 * so a new-context option would never apply. */
const userAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** The CDP call surface `applyVanderHaagsUserAgent` needs. */
export interface UserAgentOverrideTarget {
  send(
    method: "Network.setUserAgentOverride",
    params: { userAgent: string; platform: string },
  ): Promise<unknown>;
}

export function applyVanderHaagsUserAgent(cdp: UserAgentOverrideTarget) {
  return cdp.send("Network.setUserAgentOverride", {
    userAgent,
    platform: "Win32",
  });
}

/** A browser step of the Vander Haags session failed. */
export class VanderHaagsSessionError extends Data.TaggedError(
  "VanderHaagsSessionError",
)<{ step: string; detail: string }> {
  override get message() {
    return `Vander Haags could not ${this.step}: ${this.detail}`;
  }
}

function step<A>(name: string, run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new VanderHaagsSessionError({
        step: name,
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}

const blockedError = () =>
  new VanderHaagsSessionError({
    step: "read the catalog",
    detail:
      "its AWS WAF answered HTTP 403 or 429 to the browser session, so no more requests are sent to this host this run. Check whether the WAF now refuses this user agent or the browser's egress IP",
  });

const TRANSIENT_STATUS_RETRY_DELAYS = ["2 seconds", "4 seconds"] as const;

export type VanderHaagsFetchOutcome =
  | { readonly ok: true; readonly html: string; readonly status?: number; readonly finalUrl?: string; readonly headers?: ReadonlyArray<readonly [string, string]> }
  | { readonly ok: false; readonly status: number; readonly reason: string; readonly finalUrl?: string; readonly headers?: ReadonlyArray<readonly [string, string]> };

/** Retry transient 5xx responses inside the existing browser session before
 * deferring the chunk so a single upstream blip never wipes a multi-pass
 * checkpoint. Non-5xx contract errors still fail immediately. */
export function readVanderHaagsDocument(
  path: string,
  readOnce: () => Promise<VanderHaagsFetchOutcome>,
  isBlocked: () => boolean = () => false,
): Effect.Effect<string, VanderHaagsSessionError | ProviderNotReadyDeferred> {
  return Effect.gen(function* () {
    const maxAttempts = TRANSIENT_STATUS_RETRY_DELAYS.length + 1;
    const mayResend = singleTransientResend();
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        const delay = TRANSIENT_STATUS_RETRY_DELAYS[attempt - 1];
        if (delay) yield* Effect.sleep(delay);
        if (isBlocked()) return yield* Effect.fail(blockedError());
      }
      const outcome = yield* step("read " + path, readOnce);
      recordCapturedPage({ transport: "browser", url: new URL(path, VANDERHAAGS_ORIGIN).toString(), finalUrl: outcome.finalUrl, status: outcome.status ?? 200, headers: outcome.headers, body: outcome.ok ? outcome.html : null });
      if (outcome.ok) return outcome.html;
      if (outcome.status === 403 || outcome.status === 429) {
        return yield* Effect.fail(blockedError());
      }
      if (isTransientOriginStatus(outcome.status)) {
        // HTTP 500 already had this session's whole budget; 52x gets one.
        if (
          attempt + 1 < maxAttempts &&
          (outcome.status === 500 || mayResend(outcome.status))
        )
          continue;
        return yield* Effect.fail(
          new ProviderNotReadyDeferred({
            provider: "Vander Haags",
            detail: `Vander Haags inventory returned HTTP ${outcome.status} for ${path} on ${attempt + 1} attempts.`,
          }),
        );
      }
      return yield* Effect.fail(
        new VanderHaagsSessionError({
          step: "read " + path,
          detail: outcome.reason,
        }),
      );
    }
    return yield* Effect.fail(
      new VanderHaagsSessionError({
        step: "read " + path,
        detail: "exhausted retries without a document response",
      }),
    );
  });
}

export interface VanderHaagsPageSource<E = Error> {
  fetchPage(path: string): Effect.Effect<string, E>;
}

/** One session for the enclosing scope from `sessions` (the provider
 * `BROWSER_PROVIDERS` chooses), opened under its session lease and stopped
 * before the lease is released. A busy lease or plan defers the chunk. */
export function acquireVanderHaagsSession(sessions: BrowserSessionLifecycle) {
  return Effect.gen(function* () {
    const session = yield* DocumentTransport.acquireSession(sessions);
    const browser = yield* Effect.acquireRelease(
      step("connect to the remote browser", async () => {
        const { chromium } = await import("playwright-core");
        return chromium.connectOverCDP(session.wsEndpoint, { timeout: 45_000 });
      }),
      (b) => Effect.tryPromise(() => b.close()).pipe(Effect.orDie),
    );
    const context =
      browser.contexts()[0] ??
      (yield* step("open a browser context", () => browser.newContext()));
    const page =
      context.pages()[0] ??
      (yield* step("open a browser page", () => context.newPage()));
    yield* step("set the browser user agent", async () =>
      applyVanderHaagsUserAgent(await context.newCDPSession(page)),
    );
    yield* step("attach crawl observation", () => observeCrawlPage(page));
    let blocked = false;
    page.on("response", (response) => {
      if (
        URL.parse(response.url())?.origin === VANDERHAAGS_ORIGIN &&
        [403, 429].includes(response.status())
      )
        blocked = true;
    });
    let initialHtml: string | null = yield* Effect.tryPromise({
      try: async () => {
        // Normal browser navigation establishes AWS WAF's JavaScript cookie.
        const response = await page.goto(
          VANDERHAAGS_ORIGIN + VANDERHAAGS_CATALOG_PATH,
          {
            waitUntil: "domcontentloaded",
            timeout: 60_000,
          },
        );
        if (blocked || [403, 429].includes(response?.status() ?? 0))
          throw blockedError();
        await page.waitForSelector("#results .item-card", { timeout: 45_000 });
        const html = await page.content();
        recordCapturedPage({ transport: "browser", url: VANDERHAAGS_ORIGIN + VANDERHAAGS_CATALOG_PATH, finalUrl: response?.url(), status: response?.status() ?? 200, headers: (await response?.headersArray())?.map((e) => [e.name, e.value] as const), body: html });
        return html;
      },
      catch: (cause) =>
        cause instanceof VanderHaagsSessionError
          ? cause
          : new VanderHaagsSessionError({
              step: "load the first catalog page",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
    });
    return {
      fetchPage: (path: string) =>
        Effect.gen(function* () {
          if (blocked) return yield* Effect.fail(blockedError());
          const url = URL.parse(path, VANDERHAAGS_ORIGIN);
          if (
            !url ||
            url.origin !== VANDERHAAGS_ORIGIN ||
            url.username ||
            url.password ||
            url.hash ||
            !["/New-Salvage.php", "/detailview.php"].includes(url.pathname)
          )
            return yield* Effect.fail(
              new Error("Invalid Vander Haags inventory destination"),
            );
          if (path === VANDERHAAGS_CATALOG_PATH && initialHtml !== null) {
            const html = initialHtml;
            initialHtml = null;
            return html;
          }
          // Any non-catalog fetch invalidates the session-start catalog page so
          // a later closing catalog check always reads page 1 live with pages 2..N.
          initialHtml = null;
          yield* Effect.sleep("1600 millis");
          if (blocked) return yield* Effect.fail(blockedError());
          return yield* readVanderHaagsDocument(
            path,
            () =>
              page.evaluate(
                async (targetPath): Promise<VanderHaagsFetchOutcome> => {
                  const r = await fetch(targetPath, {
                    cache: "no-store",
                    signal: AbortSignal.timeout(30_000),
                    headers: { Accept: "text/html" },
                  });
                  const headers: [string, string][] = [];
                  r.headers.forEach((v, k) => headers.push([k, v]));
                  const contentType = r.headers
                    .get("content-type")
                    ?.split(";")[0]
                    ?.trim();
                  if (
                    r.status !== 200 ||
                    r.redirected ||
                    r.headers.has("content-range") ||
                    contentType !== "text/html"
                  ) {
                    return {
                      ok: false,
                      status: r.status,
                      finalUrl: r.url,
                      headers,
                      reason:
                        "Vander Haags inventory returned HTTP " +
                        r.status +
                        " or an unexpected response type",
                    };
                  }
                  const html = await r.text();
                  if (html.length > 5_000_000) {
                    return {
                      ok: false,
                      status: r.status,
                      finalUrl: r.url,
                      headers,
                      reason:
                        "Vander Haags response exceeded the document budget",
                    };
                  }
                  return { ok: true, html, status: r.status, finalUrl: r.url, headers };
                },
                url.pathname + url.search,
              ),
            () => blocked,
          );
        }),
    } satisfies VanderHaagsPageSource;
  });
}
