import { expect, test } from "bun:test";
import { launchBrowser } from "./browser-page";
import {
  CrawlTraffic,
  crawlTraffic,
} from "../../src/server/ingestion/crawl-traffic";
import { observeCrawlPage } from "../../src/server/ingestion/crawl-browser-observer";

test("Chromium host counts include redirect legs and distinguish cached and aborted requests", async () => {
  const received: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      received.push(pathname);
      if (pathname === "/start")
        return new Response(null, {
          status: 302,
          headers: { location: "/yard" },
        });
      if (pathname === "/asset")
        return new Response("asset", {
          headers: { "cache-control": "public, max-age=3600" },
        });
      return new Response("yard", { headers: { "content-type": "text/html" } });
    },
  });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const traffic = new CrawlTraffic();
    await crawlTraffic.run(traffic, () => observeCrawlPage(page));
    await page.goto(new URL("/start", server.url).href);
    await page.evaluate(async () => {
      const first = await fetch("/asset");
      await first.text();
      const second = await fetch("/asset");
      await second.text();
    });
    await page.route("**/blocked", (route) => route.abort());
    await page.evaluate(() =>
      fetch("/blocked").then(
        () => "ok",
        () => "aborted",
      ),
    );
    expect(received).toEqual(["/start", "/yard", "/asset"]);
    expect(
      traffic
        .rows()
        .map((row) => [
          row.outcome.kind,
          row.outcome.kind === "response" ? row.outcome.status : null,
          row.count,
        ]),
    ).toEqual([
      ["response", 302, 1],
      ["response", 200, 2],
      ["cached", null, 1],
      ["unanswered", null, 1],
    ]);
  } finally {
    await browser.close();
    server.stop(true);
  }
});
