// A directory row's links on a phone: the two map links stay together
// rather than one wrapping alone onto a line beside the contact icons.
import { afterAll, beforeAll, expect, test } from "bun:test";
import tailwind from "@tailwindcss/postcss";
import postcss from "postcss";
import type { Browser } from "playwright-core";
import { closePage, createPage, launchBrowser } from "./browser-page";

let browser: Browser;
let script: string;
let stylesheet: string;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ["tests/browser/fixtures/yard-directory.tsx"],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const output = build.outputs[0];
  if (!build.success || !output) throw new Error(build.logs.join("\n"));
  script = await output.text();
  stylesheet = (
    await postcss([tailwind()]).process(
      await Bun.file("src/styles/globals.css").text(),
      { from: "src/styles/globals.css" },
    )
  ).css;
  browser = await launchBrowser();
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

for (const width of [320, 390]) {
  test(`Directions and Apple Maps share a line at ${width}px`, async () => {
    const page = await createPage(browser, {
      viewport: { width, height: 700 },
    });
    try {
      await page.route("http://yard-directory.test/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/app.js")
          return route.fulfill({
            contentType: "text/javascript",
            body: script,
          });
        return route.fulfill({
          contentType: "text/html",
          // next/font defines the brand font in the app.
          body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${stylesheet}:root{--font-brand:ui-monospace}</style></head><body><script>globalThis.process={env:{NODE_ENV:"production"}}</script><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
        });
      });
      await page.goto("http://yard-directory.test/");
      const top = async (name: RegExp) => {
        const box = await page.getByRole("link", { name }).boundingBox();
        if (!box) throw new Error(`No ${name} link`);
        return box.y;
      };
      expect(await top(/^Apple Maps directions/)).toBe(
        await top(/^Directions to/),
      );
    } finally {
      await closePage(page);
    }
  }, 30_000);
}
