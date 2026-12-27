// A filter, sort or chip change while scrolled down the results brings the
// results back to the top of the screen, under the sticky header and search
// bar, instead of leaving the buyer at the footer of a shorter list.
import { afterAll, beforeAll, expect, test } from "bun:test";
import tailwind from "@tailwindcss/postcss";
import postcss from "postcss";
import type { Browser, Page } from "playwright-core";
import { closePage, createPage, launchBrowser } from "./browser-page";
import {
  bundleSharedSearchFixture,
  renderSharedSearchFixture,
} from "./fixtures/build-shared-search";

let browser: Browser;
let script: string;
let stylesheet: string;

beforeAll(async () => {
  [script, stylesheet] = await Promise.all([
    bundleSharedSearchFixture("browser").then((output) => output.text()),
    Bun.file("src/styles/globals.css")
      .text()
      .then(
        async (source) =>
          (
            await postcss([tailwind()]).process(source, {
              from: "src/styles/globals.css",
            })
          ).css,
      ),
  ]);
  browser = await launchBrowser();
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

// iOS Safari, where the drawer fixes the page in place while it is open and
// scrolls it back to where it was when it closes.
const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";

async function open(
  search: string,
  width: number,
  height: number,
  userAgent?: string,
) {
  const page = await createPage(browser, {
    viewport: { width, height },
    userAgent,
  });
  page.setDefaultTimeout(10_000);
  await page.route("http://shared-search.test/**", async (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({
      contentType: url.pathname === "/app.js" ? "text/javascript" : "text/html",
      body:
        url.pathname === "/app.js"
          ? script
          : // The padding stands in for the site header the toolbar sticks
            // under, and the block after the page for the site footer, which
            // a shorter list leaves the buyer looking at.
            (await renderSharedSearchFixture(url.search)).replace(
              "</head>",
              `<style>${stylesheet}body{padding-top:4rem}@media(min-width:40rem){body{padding-top:4.5rem}}body::after{content:"";display:block;height:1200px}</style></head>`,
            ),
    });
  });
  await page.route("http://unused.test/**", (route) => route.abort());
  await page.route("https://wsrv.nl/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="gray"/></svg>',
    }),
  );
  await page.goto(`http://shared-search.test/search?${search}`);
  await page.getByRole("heading", { name: /^[\d,]+ vehicles?$/ }).waitFor();
  await page.waitForFunction(() => "fixtureRouterTransitionStart" in window);
  return page;
}

/** Scrolls well past the results' heading, as a buyer reading the list. */
async function scrollDown(page: Page) {
  await page.waitForFunction(
    () => document.documentElement.scrollHeight >= window.innerHeight + 1600,
  );
  await page.evaluate(() => window.scrollTo(0, 2500));
  await page.waitForFunction(() => window.scrollY > 1500);
}

/** Where the results' top sits against what the sticky toolbar covers. */
function resultsTop(page: Page) {
  return page.evaluate(() => {
    const heading = [...document.querySelectorAll("h2")].find((element) =>
      /vehicles?$|^No /.test(element.textContent ?? ""),
    );
    const toolbar = document.querySelector("main .sticky");
    return {
      heading: heading?.getBoundingClientRect().top ?? null,
      covered: toolbar?.getBoundingClientRect().bottom ?? null,
      scrollY: window.scrollY,
    };
  });
}

async function waitForHeadingJustBelowToolbar(page: Page) {
  await page.waitForFunction(() => {
    const heading = [...document.querySelectorAll("h2")].find((element) =>
      /vehicles?$|^No /.test(element.textContent ?? ""),
    );
    const toolbar = document.querySelector("main .sticky");
    if (!heading || !toolbar) return false;
    const headingTop = heading.getBoundingClientRect().top;
    const covered = toolbar.getBoundingClientRect().bottom;
    return headingTop >= covered && headingTop - covered < 120;
  });
  expectHeadingJustBelowToolbar(await resultsTop(page));
}

async function waitAnimationFrames(page: Page, count: number) {
  await page.evaluate(
    (frames) =>
      new Promise<void>((resolve) => {
        const step = (remaining: number) => {
          if (remaining <= 0) resolve();
          else requestAnimationFrame(() => step(remaining - 1));
        };
        step(frames);
      }),
    count,
  );
}

function expectHeadingJustBelowToolbar(top: {
  heading: number | null;
  covered: number | null;
}) {
  if (top.heading === null || top.covered === null)
    throw new Error(`No results heading or toolbar: ${JSON.stringify(top)}`);
  // Visible below the toolbar, near the top of the screen (the empty
  // state's own padding puts its heading lowest).
  expect(top.heading).toBeGreaterThanOrEqual(top.covered);
  expect(top.heading - top.covered).toBeLessThan(120);
}

async function pickSort(page: Page, name: string) {
  await page.getByRole("combobox", { name: /^Sort vehicles:/ }).click();
  await page.getByRole("option", { name, exact: true }).click();
}

for (const [width, height] of [
  [390, 844],
  [1440, 900],
] as const) {
  test(`a sort change while scrolled down shows the results from the top: ${width}px`, async () => {
    const page = await open("q=pagination", width, height);
    try {
      await scrollDown(page);
      await pickSort(page, "Oldest First");
      await page
        .getByRole("combobox", { name: /^Sort vehicles: Oldest/ })
        .waitFor();
      await waitForHeadingJustBelowToolbar(page);
    } finally {
      await closePage(page);
    }
  }, 30_000);

  test(`a sort change near the top leaves the scroll alone: ${width}px`, async () => {
    const page = await open("q=pagination", width, height);
    try {
      await pickSort(page, "Oldest First");
      await page
        .getByRole("combobox", { name: /^Sort vehicles: Oldest/ })
        .waitFor();
      await waitAnimationFrames(page, 4);
      expect((await resultsTop(page)).scrollY).toBe(0);
    } finally {
      await closePage(page);
    }
  }, 30_000);
}

test("removing a chip while scrolled down shows the results from the top", async () => {
  const page = await open("q=pagination&states=Alabama", 1440, 900);
  try {
    await scrollDown(page);
    await page
      .getByRole("group", { name: "Active filters" })
      .getByRole("button", { name: /^Remove .*Alabama/ })
      .click();
    await page.waitForFunction(() => !location.search.includes("states="));
    await waitForHeadingJustBelowToolbar(page);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a filter from the phone drawer that empties the results shows the empty state once the drawer closes", async () => {
  const page = await open("q=pagination", 390, 844, IPHONE_SAFARI);
  try {
    await scrollDown(page);
    await page.getByRole("button", { name: /^Filters/ }).click();
    const drawer = page.getByRole("dialog");
    // The fixture's vehicles have no arrival dates, so none match.
    await drawer
      .getByRole("button", { name: "Last 24 hours", exact: true })
      .click();
    await drawer.getByRole("button", { name: "Show 0 vehicles" }).waitFor();
    // The drawer holds the page in place behind it until it closes.
    expect(await page.evaluate(() => document.body.style.position)).toBe(
      "fixed",
    );
    await drawer.getByRole("button", { name: /^Show / }).click();
    await drawer.waitFor({ state: "detached" });
    await waitForHeadingJustBelowToolbar(page);
  } finally {
    await closePage(page);
  }
}, 30_000);
