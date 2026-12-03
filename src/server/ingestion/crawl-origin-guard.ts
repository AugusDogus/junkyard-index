import type { Page } from "playwright-core";
import {
  getGlobalDispatcher,
  setGlobalDispatcher,
  type Dispatcher,
} from "undici-dispatcher";
import { urgiisOrdinarySelection } from "./urgiis-ordinary-selection";

function hostname(origin: string | URL | undefined) {
  if (!origin) return undefined;
  const url = typeof origin === "string" ? URL.parse(origin) : origin;
  return url?.hostname.replace(/\.$/, "");
}

function originRule() {
  if (process.env.VERCEL_ENV !== "production") return null;
  const selection = urgiisOrdinarySelection();
  if (!selection) return null;
  const hosts = new Set<string>();
  for (const tenant of selection.selected) {
    const host = new URL(tenant.origin).hostname;
    const base = host.replace(/^www\./, "");
    hosts.add(base);
    hosts.add("www." + base);
  }
  return { day: selection.day, hosts };
}

export function guardCrawlDispatcher(
  dispatcher: Dispatcher,
  blocked: (host: string) => boolean,
) {
  return dispatcher.compose((dispatch) => (options, handler) => {
    const host = hostname(options.origin);
    if (host && blocked(host))
      throw new Error(
        "The ordinary crawl owns " +
          host +
          " for this UTC day. Use the shared crawl budget for its requests.",
      );
    return dispatch(options, handler);
  });
}

const installed = new WeakSet<Dispatcher>();

/** Node fetch invokes its global dispatcher for every HTTP redirect leg.
 * The selected sender uses the dedicated, admitted transport instead. */
export function installCrawlOriginGuard() {
  const rule = originRule();
  if (!rule) return;
  const current = getGlobalDispatcher();
  if (installed.has(current)) return;
  const guarded = guardCrawlDispatcher(
    current,
    (host) =>
      new Date().toISOString().slice(0, 10) <= rule.day && rule.hosts.has(host),
  );
  setGlobalDispatcher(guarded);
  installed.add(guarded);
}

export function protectedCrawlHosts() {
  const rule = originRule();
  return rule && new Date().toISOString().slice(0, 10) <= rule.day
    ? rule.hosts
    : new Set<string>();
}

export function browserCrawlBlockPatterns(hosts: ReadonlySet<string>) {
  return [...hosts].flatMap((host) =>
    [host, host + "."].flatMap((name) => [
      "*://" + name + "/*",
      "*://" + name + ":*/*",
      "*://*@" + name + "/*",
      "*://*@" + name + ":*/*",
    ]),
  );
}

export async function blockBrowserCrawlHosts(
  page: Page,
  hosts: ReadonlySet<string>,
) {
  if (!hosts.size) return;
  // Playwright routes only the first leg of a navigation. Intercept enrolled
  // destinations at Chromium's request stage, including redirect legs.
  const session = await page.context().newCDPSession(page);
  const urls = browserCrawlBlockPatterns(hosts);
  await session.send("Network.enable");
  await session.send("Network.setBypassServiceWorker", { bypass: true });
  session.on("Fetch.requestPaused", ({ requestId }) => {
    void session
      .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
      .catch(() => {
        // The request stays paused if rejection fails. Close the session page.
        void page.close().catch(() => undefined);
      });
  });
  await session.send("Fetch.enable", {
    patterns: urls.map((urlPattern) => ({ urlPattern })),
  });
}

export async function protectCrawlBrowser(page: Page) {
  await blockBrowserCrawlHosts(page, protectedCrawlHosts());
}
