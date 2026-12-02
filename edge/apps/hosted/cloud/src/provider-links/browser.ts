import type { Browser, HTTPRequest } from "@cloudflare/puppeteer";
import type { FetchedPage } from "./check.ts";

type Page = Extract<FetchedPage, { kind: "page" }>;

type BrowserResult =
  | { kind: "rendered"; page: FetchedPage }
  | { kind: "unavailable"; reason: string };

export type Render = (
  page: Page,
  read: (href: string) => Promise<FetchedPage>,
) => Promise<BrowserResult>;

/** The session has no outbound domains. Fulfill ordinary same-origin GETs
 * from the monitor's shared budget. Reuse the exact top-level response. */
export const browserRender =
  (launch: () => Promise<Browser>): Render =>
  async (document, read) => {
    const browser = await launch();

    try {
      const tab = await browser.newPage();
      await tab.setBypassServiceWorker(true);
      await tab.setRequestInterception(true);
      let pending = Promise.resolve();
      let unavailable = false;
      let blocked: FetchedPage | undefined;
      let count = 0;
      let accepting = true;
      const deadline = Date.now() + 45_000;

      const serve = async (request: HTTPRequest) => {
        const href = request.url();

        if (!accepting || Date.now() >= deadline || blocked || unavailable) {
          unavailable = true;

          return request.abort();
        }

        if (
          ["image", "font", "media", "stylesheet"].includes(request.resourceType()) ||
          URL.parse(href)?.pathname === "/favicon.ico"
        )
          return request.abort();

        if (
          request.method() !== "GET" ||
          URL.parse(href)?.origin !== new URL(document.finalUrl).origin ||
          ++count > 12
        ) {
          unavailable = true;

          return request.abort();
        }

        const page = href === document.finalUrl && count === 1 ? document : await read(href);

        if (page.kind === "error") {
          unavailable = true;

          return request.abort();
        }

        if (page.challengeHeader || [401, 403, 429, 503].includes(page.status)) {
          blocked = page;

          return request.abort();
        }

        // A subresource redirect or an error leaves the app incomplete.
        if (page.finalUrl !== href || page.status < 200 || page.status >= 300) {
          unavailable = true;

          return request.abort();
        }

        await request.respond({
          status: page.status,
          contentType: page.contentType ?? "text/html",
          body: page.body,
        });
      };

      let handlerError: Error | null = null;
      tab.on("request", (request) => {
        pending = pending
          .then(() => serve(request))
          .catch((cause: Error) => {
            handlerError = cause;
            unavailable = true;
          });
      });

      try {
        await tab.goto(document.finalUrl, { waitUntil: "networkidle0", timeout: 45_000 });
      } catch {
        unavailable = true;
      } finally {
        accepting = false;
        await pending;
      }

      if (handlerError) throw handlerError;

      if (blocked) return { kind: "rendered", page: blocked };

      if (unavailable || tab.url() !== document.finalUrl)
        return {
          kind: "unavailable",
          reason: "The page required an unsupported or deferred browser request.",
        };

      return { kind: "rendered", page: { ...document, body: await tab.content() } };
    } finally {
      await browser.disconnect();
    }
  };
