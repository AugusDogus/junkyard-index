import { afterAll, beforeAll } from "bun:test";
import { z } from "zod";
import tailwind from "@tailwindcss/postcss";
import postcss from "postcss";
import type { Browser, Page } from "playwright-core";
import { createPage, launchBrowser } from "./browser-page";
import {
  bundleSharedSearchFixture,
  renderSharedSearchFixture,
} from "./fixtures/build-shared-search";

const requestLogSchema = z.array(
  z.object({
    indexName: z.string(),
    params: z.object({
      query: z.string().optional(),
      hitsPerPage: z.number().optional(),
      page: z.number().optional(),
      aroundRadius: z.union([z.number(), z.literal("all")]).optional(),
      aroundLatLng: z.string().optional(),
      aroundLatLngViaIP: z.boolean().optional(),
    }),
  }),
);
export async function requestLog(page: Page) {
  return requestLogSchema.parse(
    JSON.parse(
      await page.evaluate(
        () => document.documentElement.dataset.searchQueryLog ?? "[]",
      ),
    ),
  );
}

const analyticsLogSchema = z.array(
  z.object({
    event: z.string(),
    properties: z.record(z.string(), z.unknown()),
  }),
);
export async function analyticsEvents(page: Page, event: string) {
  return analyticsLogSchema
    .parse(
      JSON.parse(
        await page.evaluate(
          () => document.documentElement.dataset.analyticsEvents ?? "[]",
        ),
      ),
    )
    .filter((entry) => entry.event === event);
}
// Set by useSearchShell before each file's tests run.
export let browser: Browser;
export let script: string;
export let stylesheet: string;
// Workers that run several of these files share one bundle and stylesheet.
let assets: Promise<[script: string, stylesheet: string]> | undefined;
const loadAssets = () =>
  (assets ??= Promise.all([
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
  ]));

/** Launches the browser for the calling test file and closes it afterwards. */
export function useSearchShell() {
  beforeAll(async () => {
    [script, stylesheet] = await loadAssets();
    browser = await launchBrowser();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });
}

export async function open(
  query: string,
  width = 1440,
  height = 900,
  options: {
    /** A location preference already saved in this browser. */
    storedLocation?: { mode: "zip"; zipCode: string; lat: number; lng: number };
    /** A phone's touch screen, so the page sees a coarse pointer. */
    touch?: boolean;
  } = {},
) {
  const page = await createPage(browser, {
    viewport: { width, height },
    hasTouch: options.touch,
  });
  const html = await renderSharedSearchFixture(query);
  const { storedLocation } = options;
  if (storedLocation)
    await page.addInitScript((value) => {
      localStorage.setItem("junkyard-index:location-preference", value);
    }, JSON.stringify(storedLocation));
  await page.route("http://shared-search.test/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/search-key")
      return route.fulfill({
        json: {
          apiKey: "fixture-fetched-key",
          expiresInSeconds: 3600,
          // fixtureKeyTier=free: the server still cannot confirm the plan,
          // unless fixtureRenewedTier=full says the direct lookup now does.
          tier:
            query.includes("fixtureGuest=1") ||
            (query.includes("fixtureKeyTier=free") &&
              !query.includes("fixtureRenewedTier=full"))
              ? "free"
              : "full",
          // fixtureRenewedHidden=meeks: meeks was hidden after the page
          // rendered, so only a renewed key carries it.
          hiddenSources: query.includes("fixtureRenewedHidden=meeks")
            ? ["meeks"]
            : [],
        },
      });
    return route.fulfill({
      contentType: url.pathname === "/app.js" ? "text/javascript" : "text/html",
      body:
        url.pathname === "/app.js"
          ? script
          : // The padding stands in for the site header the toolbar sticks under.
            html.replace(
              "</head>",
              `<style>${stylesheet}body{padding-top:6.375rem}</style></head>`,
            ),
    });
  });
  // tRPC lookups the fixture does not seed go to this origin. Hold them
  // open for pending options, a pending plan or a checkout still
  // confirming; fail them otherwise.
  const holdLookups =
    query.includes("fixtureOptions=pending") ||
    query.includes("fixturePlan=pending") ||
    query.includes("subscription=success");
  await page.route("http://unused.test/**", (route) =>
    holdLookups ? undefined : route.abort(),
  );
  await page.route("https://wsrv.nl/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="gray"/></svg>',
    }),
  );
  await page.goto(`http://shared-search.test/search?${query}`);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  // Hydration answers the server's own query from the client cache, but a
  // signed-in page may still search as its plan resolves. Let those land,
  // until no search starts for 300 ms, before tests measure their own.
  let seen = -1;
  for (let quiet = 0; quiet < 6; ) {
    const count = (await requestLog(page)).length;
    quiet = count === seen ? quiet + 1 : 0;
    seen = count;
    await page.waitForTimeout(50);
  }
  return { page, html };
}

export async function scrollToEnd(page: Page) {
  await page.evaluate(() => {
    document.documentElement.dataset.searchQueryLog = "[]";
    window.scrollTo(0, document.body.scrollHeight);
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

// Algolia bills each HTTP call, so these count calls (not inner queries)
// from the action until no call has started for `quietMs`.
export async function searchCallsDuring(
  page: Page,
  action: () => Promise<void>,
  quietMs = 600,
) {
  const calls = async () =>
    Number(
      await page.evaluate(
        () => document.documentElement.dataset.searchRequests ?? "0",
      ),
    );
  const before = await calls();
  await page.evaluate(() => {
    document.documentElement.dataset.searchQueryLog = "[]";
  });
  await action();
  let seen = await calls();
  for (let quiet = 0; quiet < quietMs; quiet += 50) {
    await page.waitForTimeout(50);
    const now = await calls();
    if (now !== seen) {
      seen = now;
      quiet = 0;
    }
  }
  return { calls: seen - before, requests: await requestLog(page) };
}

export const phoenixZip = {
  mode: "zip",
  zipCode: "85001",
  lat: 33.448,
  lng: -112.074,
} as const;

export async function pickSort(page: Page, name: string) {
  await page.getByRole("combobox", { name: /^Sort vehicles:/ }).click();
  await page.getByRole("option", { name, exact: true }).click();
}

export async function openFilterPanel(page: Page) {
  await page.getByRole("button", { name: /^Filters/ }).click();
  await page.getByRole("combobox", { name: "Distance radius" }).waitFor();
}

const navigationLogSchema = z.array(
  z.object({
    href: z.string(),
    type: z.enum(["push", "replace"]),
    scroll: z.boolean(),
  }),
);
/** Client navigations the fixture's router committed, or discarded. */
export async function navigations(
  page: Page,
  key: "routerNavigations" | "discardedNavigations" = "routerNavigations",
) {
  return navigationLogSchema.parse(
    JSON.parse(
      await page.evaluate(
        (name) => document.documentElement.dataset[name] ?? "[]",
        key,
      ),
    ),
  );
}

/**
 * Clicks Last 7 days, then the link named `link` `delayMs` later (0: in the
 * same task), while the window's URL write is still queued.
 */
export async function refineThenClick(page: Page, link: string, delayMs = 0) {
  await page.evaluate(
    ([name, delay]) =>
      new Promise<void>((resolve, reject) => {
        const click = () => {
          const anchor = [
            ...document.querySelectorAll<HTMLAnchorElement>("a"),
          ].find((candidate) => candidate.textContent === name);
          if (!anchor) return reject(new Error(`No link named ${name}`));
          anchor.click();
          resolve();
        };
        [...document.querySelectorAll("button")]
          .find((button) => button.textContent === "Last 7 days")
          ?.click();
        if (delay === 0) click();
        else setTimeout(click, delay);
      }),
    [link, delayMs] as const,
  );
}
