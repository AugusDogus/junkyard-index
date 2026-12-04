import { partsGaloreScheduledDays } from "./partsgalore-selection";
import type { Page } from "playwright-core";
import {
  getGlobalDispatcher,
  setGlobalDispatcher,
  type Dispatcher,
} from "undici-dispatcher";
import { armyEnrollments } from "./army-ordinary-selection";
import { ARMY_ORIGIN } from "./army-yard-metadata";
import { urgiisOrdinarySelection } from "./urgiis-ordinary-selection";

function hostname(origin: string | URL | undefined) {
  if (!origin) return undefined;
  const url = typeof origin === "string" ? URL.parse(origin) : origin;
  return url?.hostname.replace(/\.$/, "");
}

function originRules() {
  if (process.env.VERCEL_ENV !== "production") return [];
  const selection = urgiisOrdinarySelection();
  const rules =
    selection?.selected.map((tenant) => ({
      host: new URL(tenant.origin).hostname.replace(/^www\./, ""),
      from: "",
      through: selection.day,
    })) ?? [];
  for (const { day } of armyEnrollments())
    rules.push({
      host: new URL(ARMY_ORIGIN).hostname,
      from: day,
      through: day,
    });
  for (const day of partsGaloreScheduledDays())
    rules.push({ host: "parts-galore.com", from: day, through: day });
  return rules;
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
  const rules = originRules();
  if (!rules.length) return;
  const current = getGlobalDispatcher();
  if (installed.has(current)) return;
  const guarded = guardCrawlDispatcher(current, (host) => {
    const day = new Date().toISOString().slice(0, 10);
    const base = host.replace(/^www\./, "");
    return rules.some(
      (r) => r.host === base && r.from <= day && day <= r.through,
    );
  });
  setGlobalDispatcher(guarded);
  installed.add(guarded);
}

export function protectedCrawlHosts() {
  const day = new Date().toISOString().slice(0, 10);
  const hosts = new Set<string>();
  for (const rule of originRules()) {
    if (rule.from <= day && day <= rule.through) {
      hosts.add(rule.host);
      hosts.add("www." + rule.host);
    }
  }
  return hosts;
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
