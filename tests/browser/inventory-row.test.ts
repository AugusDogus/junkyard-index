import { afterAll, beforeAll, expect, test } from "bun:test";
import tailwind from "@tailwindcss/postcss";
import postcss from "postcss";
import type { Browser, Page } from "playwright-core";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { VehicleRowPhoto } from "~/components/inventory/VehicleRowPhoto";
import { closePage, createPage, launchBrowser } from "./browser-page";

let browser: Browser;
let script: string;
let stylesheet: string;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ["tests/browser/fixtures/inventory-row.tsx"],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const output = build.outputs[0];
  if (!build.success || !output)
    throw new Error("Could not bundle inventory row fixture.");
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

async function openFixture(
  page: Page,
  mode: "rows" | "hydrate" | "targets" = "rows",
) {
  const hydrate = mode === "hydrate";
  page.setDefaultTimeout(5_000);
  await page.route("https://da8h1v3w8q6n5.cloudfront.net/**", (route) =>
    route.request().url().endsWith("broken.jpg")
      ? route.fulfill({ status: 404, body: "Photo unavailable" })
      : route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="96"><rect width="128" height="96" fill="blue"/></svg>',
        }),
  );
  await page.route("http://inventory-row.test/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/app.js")
      return route.fulfill({ contentType: "text/javascript", body: script });
    if (path === "/app.css")
      return route.fulfill({ contentType: "text/css", body: stylesheet });
    const markup = hydrate
      ? renderToString(
          createElement(VehicleRowPhoto, {
            src: "https://da8h1v3w8q6n5.cloudfront.net/kk25/broken.jpg",
          }),
        )
      : "";
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body>${markup}<script>globalThis.process={env:{NODE_ENV:"production"}}</script><script type="module" src="/app.js"></script></body></html>`,
    });
  });
  await page.goto(
    `http://inventory-row.test/${mode === "rows" ? "" : `?${mode}`}`,
  );
}

test("photos that fail before hydration also show the placeholder", async () => {
  const page = await createPage(browser);
  try {
    await openFixture(page, "hydrate");
    await page.waitForFunction(() => {
      const img = document.querySelector("img");
      return img?.complete && img.naturalWidth === 0;
    });
    await page.evaluate(() => window.dispatchEvent(new Event("hydrate-photo")));
    await page.getByText("No photo", { exact: true }).waitFor();
    expect(await page.locator("img").count()).toBe(0);
  } finally {
    await closePage(page);
  }
}, 20_000);

test("failed photos show the placeholder and a changed source can load", async () => {
  const page = await createPage(browser, {
    viewport: { width: 390, height: 844 },
  });
  try {
    await openFixture(page);
    await page.getByText("No photo", { exact: true }).nth(1).waitFor();
    expect(await page.locator("img").count()).toBe(0);
    await page.getByRole("button", { name: "Change photo" }).click();
    await page.waitForFunction(() => {
      const images = [...document.querySelectorAll("img")];
      return (
        images.length === 2 &&
        images.every((img) => img.complete && img.naturalWidth > 0)
      );
    });
    expect(await page.getByText("No photo", { exact: true }).count()).toBe(0);
  } finally {
    await closePage(page);
  }
});

for (const width of [320, 390, 1440]) {
  test(`long VINs and arrival dates stay inside inventory rows at ${width}px`, async () => {
    const page = await createPage(browser, {
      viewport: { width, height: 900 },
    });
    try {
      await openFixture(page);
      await page
        .getByRole("heading", { name: "2004 Honda Civic" })
        .first()
        .waitFor();
      const measurements = await page
        .locator("main > ul > li")
        .evaluateAll((rows) =>
          rows.map((row) => {
            row.scrollIntoView();
            const bounds = row.getBoundingClientRect();
            return {
              overflows: row.scrollWidth > row.clientWidth,
              outside: [...row.querySelectorAll("span, li")]
                .filter((element) => {
                  const rect = element.getBoundingClientRect();
                  return (
                    rect.left < bounds.left - 1 || rect.right > bounds.right + 1
                  );
                })
                .map((element) => element.textContent),
            };
          }),
        );
      expect(measurements).toHaveLength(3);
      for (const row of measurements) {
        expect(row.overflows).toBe(false);
        expect(row.outside).toEqual([]);
      }
      expect(await page.getByText("Row not listed by the yard").count()).toBe(
        0,
      );
    } finally {
      await closePage(page);
    }
  });
}

test("yard listing links draw their arrow from CSS, not an SVG per row", async () => {
  const page = await createPage(browser);
  try {
    await openFixture(page);
    const link = page.getByRole("link", { name: /Yard listing/ });
    await link.waitFor();
    expect(await page.locator("main li svg").count()).toBe(0);
    const icon = await link
      .locator('[aria-hidden="true"]')
      .evaluate((element) => {
        const style = getComputedStyle(element);
        const bounds = element.getBoundingClientRect();
        return {
          width: bounds.width,
          height: bounds.height,
          mask: style.maskImage,
          color: style.backgroundColor,
          text: getComputedStyle(element.parentElement ?? element).color,
        };
      });
    expect(icon.width).toBe(14);
    expect(icon.height).toBe(14);
    expect(icon.mask).toContain("data:image/svg+xml");
    expect(icon.color).toBe(icon.text);
  } finally {
    await closePage(page);
  }
});

for (const { width, fontSize } of [
  { width: 390, fontSize: "14px" },
  { width: 1440, fontSize: "13px" },
]) {
  test(`photos and yard listing links are tap targets at ${width}px`, async () => {
    const page = await createPage(browser, {
      viewport: { width, height: 900 },
    });
    try {
      await openFixture(page, "targets");
      const rows = page.locator("main > ul > li");
      await rows
        .nth(1)
        .getByRole("link", { name: /Yard listing/ })
        .waitFor();
      for (const index of [0, 1]) {
        const row = rows.nth(index);
        // Screen readers get one listing link per car, beside the yard link.
        expect(
          await row
            .getByRole("link")
            .evaluateAll((links) =>
              links.map((link) => link.textContent?.trim().split(/\s+/)[0]),
            ),
        ).toEqual(["Test", "Yard"]);
        const hits = await row.evaluate((element) => {
          const listing = [...element.querySelectorAll("a")].find((link) =>
            link.textContent?.startsWith("Yard listing"),
          );
          const vin = [...element.querySelectorAll("span")].find(
            (span) => span.textContent === "VIN 1234567890123456789012345",
          );
          const yard = element.querySelector(
            'a[href="/junkyards/texas/test-yard"]',
          );
          const photo = element.querySelector("img");
          if (!listing || !vin || !yard || !photo)
            throw new Error("Tap target fixture row is missing an element.");
          const center = (target: Element) => {
            const rect = target.getBoundingClientRect();
            return document.elementFromPoint(
              rect.left + rect.width / 2,
              rect.top + rect.height / 2,
            );
          };
          const vinText = vin.lastElementChild ?? vin;
          const listingBounds = listing.getBoundingClientRect();
          return {
            listingHeight: listingBounds.height,
            listingFontSize: getComputedStyle(listing).fontSize,
            // Taps across the link's box; the row clips its last half pixel.
            listingMisses: Array.from(
              { length: Math.floor(listingBounds.height) - 1 },
              (_, offset) => offset + 0.5,
            ).filter(
              (offset) =>
                document
                  .elementFromPoint(
                    listingBounds.left + 4,
                    listingBounds.top + offset,
                  )
                  ?.closest("a") !== listing,
            ),
            photo: center(photo)?.closest("a")?.getAttribute("href") ?? null,
            vin: center(vinText) === vinText,
            yard: center(yard)?.closest("a") === yard,
          };
        });
        expect(hits.listingHeight).toBeGreaterThanOrEqual(44);
        expect(hits.listingFontSize).toBe(fontSize);
        expect(hits.listingMisses).toEqual([]);
        expect(hits.photo).toBe("https://inventory-row.test/listing/123");
        expect(hits.vin).toBe(true);
        expect(hits.yard).toBe(true);
      }
    } finally {
      await closePage(page);
    }
  });
}
