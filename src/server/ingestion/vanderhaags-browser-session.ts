import { observeCrawlPage } from "./crawl-browser-observer";
import { Data, Effect } from "effect";
import {
  DocumentTransport,
  type BrowserSessionLifecycle,
} from "./document-transport";
import {
  VANDERHAAGS_CATALOG_PATH,
  VANDERHAAGS_ORIGIN,
} from "./vanderhaags-catalog";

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
        return page.content();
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
          yield* Effect.sleep("1600 millis");
          if (blocked) return yield* Effect.fail(blockedError());
          const response = yield* step("read " + path, () =>
            page.evaluate(async (path) => {
              const r = await fetch(path, {
                cache: "no-store",
                signal: AbortSignal.timeout(30_000),
                headers: { Accept: "text/html" },
              });
              if (
                r.status !== 200 ||
                r.redirected ||
                r.headers.has("content-range") ||
                r.headers.get("content-type")?.split(";")[0]?.trim() !==
                  "text/html"
              )
                throw new Error(
                  "Vander Haags inventory returned HTTP " +
                    r.status +
                    " or an unexpected response type",
                );
              const html = await r.text();
              if (html.length > 5_000_000)
                throw new Error(
                  "Vander Haags response exceeded the document budget",
                );
              return html;
            }, url.pathname + url.search),
          );
          return response;
        }),
    } satisfies VanderHaagsPageSource;
  });
}
