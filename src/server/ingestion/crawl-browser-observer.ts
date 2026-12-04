import type { Page } from "playwright-core";
import { protectCrawlBrowser } from "./crawl-origin-guard";
import { crawlTraffic, type CrawlTraffic } from "./crawl-traffic";

type BrowserResponse = {
  status: number;
  headers: Readonly<Record<string, string>>;
  fromDiskCache?: boolean;
  fromServiceWorker?: boolean;
  fromPrefetchCache?: boolean;
};

/** Attach before navigation. A redirect closes one leg and starts a second
 * with the same CDP request ID. An intercepted abort stays unanswered and
 * cannot establish capacity for another crawler. */
export async function observeCrawlPage(page: Page) {
  await protectCrawlBrowser(page);
  const traffic = crawlTraffic.getStore();
  if (!traffic) return;
  try {
    await attach(page, traffic);
  } catch {
    console.error(
      "Browser crawl evidence could not attach. Exclude this observation period from rate comparisons and check the browser session. The provider crawl will continue.",
    );
  }
}

async function attach(page: Page, traffic: CrawlTraffic) {
  const session = await page.context().newCDPSession(page);
  const pending = new Map<string, ReturnType<CrawlTraffic["dispatch"]>>();
  const cached = new Set<string>();

  function finish(id: string, response: BrowserResponse) {
    const servedLocally =
      cached.delete(id) ||
      response.fromDiskCache ||
      response.fromServiceWorker ||
      response.fromPrefetchCache;
    pending.get(id)?.(
      servedLocally
        ? { kind: "cached" }
        : {
            kind: "response",
            status: response.status,
            challenge: Object.entries(response.headers).some(
              ([name, value]) =>
                name.toLowerCase() === "cf-mitigated" &&
                value.toLowerCase() === "challenge",
            ),
          },
    );
    pending.delete(id);
  }

  session.on(
    "Network.requestWillBeSent",
    ({ requestId, request, wallTime, redirectResponse }) => {
      if (redirectResponse) finish(requestId, redirectResponse);
      const url = URL.parse(request.url);
      if (url?.protocol === "https:" || url?.protocol === "http:")
        pending.set(
          requestId,
          traffic.dispatch(url.hostname, "browser", wallTime * 1000),
        );
    },
  );
  session.on("Network.requestServedFromCache", ({ requestId }) =>
    cached.add(requestId),
  );
  session.on("Network.responseReceived", ({ requestId, response }) =>
    finish(requestId, response),
  );
  session.on("Network.loadingFailed", ({ requestId }) => {
    cached.delete(requestId);
    pending.delete(requestId);
  });
  await session.send("Network.enable");
}
