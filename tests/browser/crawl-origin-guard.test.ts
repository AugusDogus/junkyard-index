import { expect, test } from "bun:test";
import { blockBrowserCrawlHosts } from "../../src/server/ingestion/crawl-origin-guard";
import { launchBrowser } from "./browser-page";

test("Chromium blocks protected redirect legs and subresources before send", async () => {
  let blockedHits = 0;
  const target = Bun.serve({
    hostname: "127.0.0.2",
    port: 0,
    fetch() {
      blockedHits++;
      return new Response("protected");
    },
  });
  const primary = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/foreign") return Response.redirect(target.url.href);
      if (path === "/same")
        return Response.redirect(new URL("/allowed", request.url).href);
      return new Response(
        '<!doctype html><img src="' + target.url.href + '"><p>allowed</p>',
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(new URL("/foreign", primary.url).href);
    expect(blockedHits).toBe(1);
    await blockBrowserCrawlHosts(page, new Set(["127.0.0.2"]));
    await page.route("**/*", (route) => route.continue());

    await page.goto(new URL("/foreign", primary.url).href).catch(() => null);
    expect(blockedHits).toBe(1);
    const assets = await browser.newPage();
    await blockBrowserCrawlHosts(assets, new Set(["127.0.0.2"]));
    await assets.route("**/*", (route) => route.continue());
    await assets.goto(new URL("/same", primary.url).href, {
      waitUntil: "load",
    });
    expect(await assets.locator("p").textContent()).toBe("allowed");
    expect(blockedHits).toBe(1);
  } finally {
    await browser.close();
    primary.stop(true);
    target.stop(true);
  }
}, 15000);
