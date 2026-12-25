import { expect, test } from "bun:test";
import type { Locator } from "playwright-core";
import { closePage } from "./browser-page";
import {
  open,
  searchCallsDuring,
  phoenixZip,
  openFilterPanel,
  navigations,
  refineThenClick,
  useSearchShell,
} from "./search-shell-page";

useSearchShell();

// Back and Forward return to searches this page already ran, which the
// search client answers from its cache, so each costs at most one call and
// never one for the search being left.
test("Back and Forward across a window and a radius change search only the destination", async () => {
  const { page } = await open("q=pagination", 1440, 900, {
    storedLocation: phoenixZip,
  });
  try {
    await openFilterPanel(page);
    const start = page.url();
    const length = await page.evaluate(() => history.length);
    const window = await searchCallsDuring(page, () =>
      page.getByRole("button", { name: "Last 7 days", exact: true }).click(),
    );
    expect(window.calls).toBe(1);
    const radius = await searchCallsDuring(page, async () => {
      await page
        .getByRole("combobox", { name: "Distance radius" })
        .selectOption("50");
    });
    expect(radius.calls).toBe(1);
    expect(radius.requests[0]?.params.aroundRadius).toBe(80467);
    const changed = page.url();
    // The window adds an entry; the radius replaces it.
    expect(await page.evaluate(() => history.length)).toBe(length + 1);
    const chips = page.getByRole("group", { name: "Active filters" });
    const back = await searchCallsDuring(page, async () => {
      await page.goBack();
    });
    expect(page.url()).toBe(start);
    expect(back.calls).toBeLessThanOrEqual(1);
    for (const { params } of back.requests)
      expect(params.aroundRadius).toBeUndefined();
    expect(await chips.count()).toBe(0);
    const forward = await searchCallsDuring(page, async () => {
      await page.goForward();
    });
    expect(page.url()).toBe(changed);
    expect(forward.calls).toBeLessThanOrEqual(1);
    for (const { params } of forward.requests)
      expect(params.aroundRadius).toBe(80467);
    expect(await chips.getByRole("button", { name: /^Remove / }).count()).toBe(
      2,
    );
  } finally {
    await closePage(page);
  }
}, 30_000);

// #345: Next cancels a client navigation when a history write it did not
// make lands, and a refine queues one. The navigation must commit, as the
// Link asked for it, and the queued write must not land under it.
for (const [delayMs, query, link] of [
  [0, "q=pagination&fixtureGuest=1", "See Pricing"],
  [0, "q=pagination&fixtureLinks=1", "Pricing link"],
  [20, "q=pagination&fixtureLinks=1", "Pricing link"],
] as const)
  test(`${link} clicked ${delayMs ? `${delayMs} ms after` : "in the same task as"} a refine still navigates`, async () => {
    const { page } = await open(query);
    try {
      await openFilterPanel(page);
      await page.getByRole("link", { name: link, exact: true }).waitFor();
      await refineThenClick(page, link, delayMs);
      await page.waitForFunction(
        () => document.documentElement.dataset.routerNavigations !== undefined,
        undefined,
        { timeout: 5000 },
      );
      await page.waitForTimeout(300);
      expect(await navigations(page)).toEqual([
        {
          href: "http://shared-search.test/pricing",
          type: "push",
          scroll: true,
        },
      ]);
      expect(await navigations(page, "discardedNavigations")).toEqual([]);
    } finally {
      await closePage(page);
    }
  }, 30_000);

test("a Link with replace, clicked right after a refine, replaces the entry", async () => {
  const { page } = await open("q=pagination&fixtureLinks=1");
  try {
    await openFilterPanel(page);
    const length = await page.evaluate(() => history.length);
    await refineThenClick(page, "Replace link");
    await page.waitForFunction(
      () => new URLSearchParams(location.search).get("q") === "replaced",
    );
    await page.waitForTimeout(300);
    expect(await navigations(page)).toEqual([
      {
        href: "http://shared-search.test/search?q=replaced",
        type: "replace",
        scroll: true,
      },
    ]);
    expect(await navigations(page, "discardedNavigations")).toEqual([]);
    expect(await page.evaluate(() => history.length)).toBe(length);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a Link with scroll={false}, clicked right after a refine, keeps the scroll position", async () => {
  const { page } = await open("q=pagination&fixtureLinks=1");
  try {
    await openFilterPanel(page);
    await page.evaluate(() => window.scrollTo(0, 400));
    const scrollY = await page.evaluate(() => window.scrollY);
    expect(scrollY).toBeGreaterThan(0);
    await refineThenClick(page, "Keep scroll link");
    await page.waitForFunction(
      () => new URLSearchParams(location.search).get("sort") === "oldest",
    );
    await page.waitForTimeout(300);
    expect(await navigations(page)).toEqual([
      {
        href: "http://shared-search.test/search?q=pagination&sort=oldest",
        type: "push",
        scroll: false,
      },
    ]);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a plain link to a route outside the app, clicked right after a refine, loads that route", async () => {
  const { page } = await open("q=pagination&fixtureLinks=1");
  try {
    await page.route("http://shared-search.test/api/fixture-export", (route) =>
      route.fulfill({ contentType: "text/plain", body: "fixture export" }),
    );
    await openFilterPanel(page);
    const loaded = page.waitForURL(
      "http://shared-search.test/api/fixture-export",
      {
        timeout: 5000,
      },
    );
    // The router never sees it: the page it recorded navigations on unloads.
    await refineThenClick(page, "Plain link");
    await loaded;
    expect(await page.textContent("body")).toBe("fixture export");
  } finally {
    await closePage(page);
  }
}, 30_000);

// Clicks Next leaves to the browser start no client navigation, so the page
// keeps writing its URL.
const BROWSER_CLICKS: [string, string, Parameters<Locator["click"]>[0]][] = [
  ["a Ctrl click", "Pricing link", { modifiers: ["ControlOrMeta"] }],
  ["a middle click", "Pricing link", { button: "middle" }],
  ["a target=_blank link", "New tab link", {}],
];
for (const [label, link, click] of BROWSER_CLICKS)
  test(`${label} right after a refine leaves the page writing its URL`, async () => {
    const { page } = await open("q=pagination&fixtureLinks=1");
    try {
      // The browser opens these in a new tab, which this test does not need.
      page.context().on("page", (opened) => void opened.close());
      await openFilterPanel(page);
      await page
        .getByRole("button", { name: "Last 7 days", exact: true })
        .click();
      await page.getByRole("link", { name: link, exact: true }).click(click);
      await page.waitForFunction(() =>
        new URLSearchParams(location.search).has("arrivalWindow[]"),
      );
      await page
        .getByRole("button", { name: "Last 24 hours", exact: true })
        .click();
      await page.waitForFunction(
        () =>
          new URLSearchParams(location.search).get("arrivalWindow[]") === "24h",
      );
      await page.waitForTimeout(300);
      expect(new URL(page.url()).pathname).toBe("/search");
      expect(await navigations(page)).toEqual([]);
    } finally {
      await closePage(page);
    }
  }, 30_000);

test("a capability remount keeps the URL and sends only its own search", async () => {
  const query =
    "q=toyota+venza&sort=oldest&yardTypes%5B%5D=all&minYear=2005&arrivalWindow%5B%5D=7d";
  const { page } = await open(query);
  try {
    const before = page.url();
    const length = await page.evaluate(() => history.length);
    const remount = await searchCallsDuring(page, () =>
      page
        .getByRole("button", { name: "Reload capabilities", exact: true })
        .click(),
    );
    // Its one search repeats the server's, which the client answers from
    // cache, and nothing else is searched.
    expect(remount.calls).toBeLessThanOrEqual(1);
    for (const request of remount.requests)
      expect(request).toMatchObject({
        indexName: "vehicles_oldest",
        params: { query: "toyota venza" },
      });
    expect(page.url()).toBe(before);
    expect(await page.evaluate(() => history.length)).toBe(length);
    const chips = page.getByRole("group", { name: "Active filters" });
    expect(await chips.getByRole("button", { name: /^Remove / }).count()).toBe(
      3,
    );
  } finally {
    await closePage(page);
  }
}, 30_000);
