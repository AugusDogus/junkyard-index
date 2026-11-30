import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Browser } from "playwright-core";
import { z } from "zod/v4";
import { ShadowSubmission } from "~/lib/search-shadow-batch";
import { launchBrowser, createPage, closePage } from "./browser-page";

let browser: Browser;
let server: Bun.Server<undefined>;
let requests = 0;
const hits = Array.from({ length: 48 }, (_, i) => ({
  objectID: "1FTPW14596K" + String(i).padStart(6, "0"),
  source: "gopullit",
  make: "Ford",
  model: "F-150",
  year: 2012,
}));
beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ["tests/browser/fixtures/search-shadow-mount.tsx"],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const output = build.outputs[0];
  if (!output) throw new Error(build.logs.join("\n"));
  const script = await output.text();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/app.js")
        return new Response(script, {
          headers: { "content-type": "text/javascript" },
        });
      if (url.pathname === "/1/indexes/*/queries") {
        const body = z
          .object({
            requests: z.array(
              z.object({
                page: z.number().default(0),
                hitsPerPage: z.number(),
              }),
            ),
          })
          .parse(await request.json());
        requests++;
        return Response.json({
          results: body.requests.map(({ page, hitsPerPage }) => ({
            page,
            hitsPerPage,
            nbHits: 48,
            exhaustiveNbHits: true,
            hits: hits.slice(page * hitsPerPage, (page + 1) * hitsPerPage),
          })),
        });
      }
      return new Response(
        '<!doctype html><html><head><style>article{height:240px;overflow:hidden}</style></head><body><script>globalThis.process={env:{NODE_ENV:"production"}}</script><script type="module" src="/app.js"></script></body></html>',
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  browser = await launchBrowser();
}, 30000);
afterAll(async () => {
  server?.stop();
  await browser?.close();
});

for (const mode of [
  "capped",
  "widget",
  "virtual",
  "scroll",
  "next-page",
  "hidden",
  "memo",
  "mixed",
  "overlap",
  "restored",
  "mixed-model",
  "rotated",
  "rotated-after",
  "late",
  "hydrated",
]) {
  test("physical search mounts: " + mode, async () => {
    const page = await createPage(browser, {
      viewport: { width: 390, height: 640 },
    });
    const external: string[] = [];
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.route("**/*", (route) => {
        if (new URL(route.request().url()).origin === server.url.origin)
          return route.continue();
        external.push(route.request().url());
        return route.abort();
      });
      const before = requests;
      await page.goto(new URL("?" + mode, server.url).href);
      await page.waitForFunction(
        () => document.querySelector("article") || document.body.dataset.error,
      );
      expect(await page.locator("body").getAttribute("data-error")).toBeNull();
      const mountCount = await page.locator("article").count();
      if (mode === "scroll" || mode === "next-page") {
        for (let target = 3; target < 48; target += 3) {
          await page.evaluate((y) => scrollTo(0, y), target * 240);
          await page
            .locator('dd[data-search-slot="' + target + '"]')
            .waitFor({ state: "attached" });
        }
        await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
        await page
          .locator('dd[data-search-slot="47"]')
          .waitFor({ state: "attached" });
      }
      await page.getByRole("button", { name: "Flush" }).dispatchEvent("click");
      const physical = mode === "mixed" || mode === "next-page" ? 2 : 1;
      await page.waitForFunction(
        (n) => document.querySelectorAll("output").length === n,
        physical,
      );
      expect(requests - before).toBe(physical);
      const reports = (await page.locator("output").allTextContents()).map(
        (row) => ShadowSubmission.parse(JSON.parse(row)),
      );
      const mounted = reports.flatMap((r) =>
        r.kind === "paired"
          ? r.pages.flatMap((p) => (p.mounted ? [p.mounted] : []))
          : [],
      );
      if (mode === "capped" || mode === "widget") {
        expect(mountCount).toBe(24);
        expect(mounted).toEqual([
          { visibleLimit: 24, positions: hits.slice(0, 24).map((_, i) => i) },
        ]);
      } else if (mode === "virtual") {
        expect(mountCount).toBeGreaterThan(0);
        expect(mountCount).toBeLessThan(48);
        expect(mounted).toEqual([
          {
            visibleLimit: null,
            positions: hits.slice(0, mountCount).map((_, i) => i),
          },
        ]);
      } else if (mode === "next-page") {
        expect(reports[0]).toMatchObject({
          kind: "paired",
          pages: [{ effectivePage: 0 }],
        });
        expect(reports[1]).toMatchObject({
          kind: "paired",
          pages: [{ effectivePage: 1 }],
        });
        expect(mounted).toEqual([
          { visibleLimit: null, positions: hits.slice(24).map((_, i) => i) },
        ]);
      } else if (mode === "scroll") {
        expect(mounted).toEqual([
          { visibleLimit: null, positions: hits.map((_, i) => i) },
        ]);
      } else {
        expect(mountCount).toBe(24);
        expect(mounted).toEqual([]);
      }
      expect(errors).toEqual([]);
      expect(external).toEqual([]);
    } finally {
      await closePage(page);
    }
  }, 20000);
}
