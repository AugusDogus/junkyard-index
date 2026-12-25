import { expect, test } from "bun:test";
import { closePage, createPage } from "./browser-page";
import { renderSharedSearchFixture } from "./fixtures/build-shared-search";
import {
  browser,
  script,
  requestLog,
  open,
  useSearchShell,
} from "./search-shell-page";

useSearchShell();

test("SSR sends one full visitor page with eager images and no teasers", async () => {
  const { page, html } = await open(
    "q=pagination&fixtureGuest=1&fixtureMobile=1",
    390,
    844,
  );
  try {
    expect(html).toContain("<img");
    expect(html).toContain('fetchPriority="high"');
    expect(html).toContain("Showing 24");
    expect(html).toContain('"hitsPerPage":24');
    expect(html).toContain('"attributesToHighlight":[]');
    expect(html).not.toContain('"objectID":"pagination-71"');
    expect(await page.locator("[inert]").count()).toBe(0);
    await page.getByRole("heading", { name: "1995 Pagination Car" }).waitFor();
    expect(await page.locator("[inert] a, [inert] button").count()).toBe(0);
    expect(
      await page.locator("h3").filter({ hasText: "Pagination Car" }).count(),
    ).toBe(24);
    expect(await page.locator("img").first().getAttribute("loading")).toBe(
      "eager",
    );
    expect(
      await page.getByRole("link", { name: "View inventory" }).count(),
    ).toBe(24);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a person on the default page gets results after hydration without a server search", async () => {
  const userAgent =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const { page, html } = await open(
    `fixtureGuest=1&fixtureUserAgent=${encodeURIComponent(userAgent)}`,
  );
  try {
    expect(html).toContain('<meta name="fixture-server-searches" content="0">');
    expect(html).not.toContain("InstantSearchInitialResults");
    await page.getByRole("heading", { name: "2011 Toyota Venza" }).waitFor();
    await page.waitForTimeout(1000);
    expect(
      (await requestLog(page)).filter(
        ({ params }) => (params.hitsPerPage ?? 0) > 0,
      ),
    ).toHaveLength(1);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a crawler's /search render has one H1 and an intro before hydration", async () => {
  const userAgent =
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
  const { page, html } = await open(
    `fixtureGuest=1&fixtureUserAgent=${encodeURIComponent(userAgent)}`,
  );
  try {
    expect(html).toContain('<meta name="fixture-server-searches" content="0">');
    const body = html.slice(html.indexOf('<div id="root">'));
    expect(body.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(body).toMatch(/<h1[^>]*>Search salvage yard inventory<\/h1>/);
    expect(body).toContain(
      "Search live donor vehicles across salvage yard networks",
    );
    // Hydrated, the page keeps exactly one H1 with the same name.
    expect(await page.locator("h1").allTextContents()).toEqual([
      "Search salvage yard inventory",
    ]);
    // It sits in a landmark, since the search's <main> renders after it.
    expect(
      await page
        .getByRole("region", { name: "Search salvage yard inventory" })
        .locator("h1")
        .count(),
    ).toBe(1);
  } finally {
    await closePage(page);
  }
}, 30_000);

// Rendering crawlers such as Googlebot run scripts. Each search they ran
// would spend the shared monthly Algolia quota.
for (const query of ["q=toyota+venza", "", "sort=distance"]) {
  test(`a rendering crawler never searches after hydration: ${query || "default page"}`, async () => {
    const userAgent =
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
    const fixtureQuery = `${query}&fixtureGuest=1&fixtureUserAgent=${encodeURIComponent(userAgent)}`;
    const page = await createPage(browser);
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    try {
      const html = await renderSharedSearchFixture(fixtureQuery);
      await page.route("http://shared-search.test/**", (route) => {
        const url = new URL(route.request().url());
        return url.pathname === "/app.js"
          ? route.fulfill({ contentType: "text/javascript", body: script })
          : url.pathname === "/search"
            ? route.fulfill({ contentType: "text/html", body: html })
            : route.abort();
      });
      await page.route("http://unused.test/**", (route) => route.abort());
      await page.goto(`http://shared-search.test/search?${fixtureQuery}`);
      // Page load means the fixture has hydrated; give a search time to start.
      await page.waitForTimeout(1000);
      expect(await requestLog(page)).toEqual([]);
      expect(
        requests.filter((url) => url.includes("/api/") || /algolia/i.test(url)),
      ).toEqual([]);
      // It keeps the loading search a person sees before hydration.
      expect(await page.getByLabel("Loading search").count()).toBe(1);
      expect(await page.getByRole("searchbox").count()).toBe(0);
    } finally {
      await closePage(page);
    }
  }, 30_000);
}

test("a person taken for a crawler can start the search", async () => {
  const userAgent =
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
  const { page } = await open(
    `q=toyota+venza&fixtureGuest=1&fixtureUserAgent=${encodeURIComponent(userAgent)}`,
  );
  try {
    expect(await requestLog(page)).toEqual([]);
    await page.getByRole("button", { name: "Start search" }).click();
    await page.getByRole("heading", { name: "2011 Toyota Venza" }).waitFor();
    expect(
      (await requestLog(page)).some(
        ({ params }) => params.query === "toyota venza",
      ),
    ).toBe(true);
    // The started search keeps the page's one H1.
    expect(await page.locator("h1").allTextContents()).toEqual([
      "Search salvage yard inventory",
    ]);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a guest's specific search gets results after hydration without a server search", async () => {
  const userAgent =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const { page, html } = await open(
    `q=toyota+venza&fixtureGuest=1&fixtureUserAgent=${encodeURIComponent(userAgent)}`,
  );
  try {
    expect(html).toContain('<meta name="fixture-server-searches" content="0">');
    expect(html).not.toContain("InstantSearchInitialResults");
    await page.getByRole("heading", { name: "2011 Toyota Venza" }).waitFor();
    // Give a repeated search time to start: a guest spends exactly one.
    await page.waitForTimeout(1000);
    expect(
      (await requestLog(page)).filter(
        ({ params }) =>
          params.query === "toyota venza" && (params.hitsPerPage ?? 0) > 0,
      ),
    ).toHaveLength(1);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a signed-in person's server-rendered search is not repeated by the browser after hydration", async () => {
  const userAgent =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const { page, html } = await open(
    `q=toyota+venza&fixtureUserAgent=${encodeURIComponent(userAgent)}`,
  );
  try {
    expect(html).toContain("InstantSearchInitialResults");
    expect(html).not.toContain(
      '<meta name="fixture-server-searches" content="0">',
    );
    await page.getByRole("heading", { name: "2011 Toyota Venza" }).waitFor();
    // Hydration answers the server's query from the client cache.
    await page.waitForTimeout(1000);
    expect(
      (await requestLog(page)).filter(
        ({ params }) =>
          params.query === "toyota venza" && (params.hitsPerPage ?? 0) > 0,
      ),
    ).toEqual([]);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("visitor pages include a free radius and stop after 24 results", async () => {
  // A radius applies only around an origin, here the shared URL's.
  const { page, html } = await open(
    "q=pagination&sort=distance&radius=100&lat=33.448&lng=-112.074&fixtureGuest=1",
  );
  try {
    expect(html).toContain('"aroundRadius":160934');
    expect(html).toContain('"aroundLatLng":"33.448, -112.074"');
    await page.getByRole("button", { name: /^Filters/ }).click();
    expect(
      await page
        .getByRole("combobox", { name: "Distance radius", exact: true })
        .inputValue(),
    ).toBe("100");
    await page.evaluate(() => {
      document.documentElement.dataset.searchQueryLog = "[]";
      window.scrollTo(0, document.body.scrollHeight);
    });
    await page
      .getByRole("heading", {
        name: "Upgrade to Lite to see every result.",
        exact: true,
      })
      .waitFor();
    expect(
      (await requestLog(page)).filter(({ params }) => (params.page ?? 0) > 0),
    ).toEqual([]);
    expect(
      await page
        .getByRole("link", { name: /^View inventory for the / })
        .count(),
    ).toBe(24);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a blocked search backend says yard pages still work, without vendor text", async () => {
  const { page } = await open("q=pagination&fixtureGuest=1");
  try {
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    await page.getByRole("searchbox").fill("blocked");
    await page.getByRole("searchbox").press("Enter");
    await page.getByText("Yard pages still work.").waitFor();
    expect(
      await page
        .getByRole("link", { name: "Browse yards" })
        .getAttribute("href"),
    ).toBe("/junkyards");
    expect(await page.getByText("Application is blocked").count()).toBe(0);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("filter options come from Turso without an Algolia facet query", async () => {
  const { page } = await open("q=toyota");
  try {
    await page.getByRole("heading", { name: "2011 Toyota Venza" }).waitFor();
    await page.getByRole("button", { name: /^Filters/ }).click();
    await page.getByRole("button", { name: /^Make/ }).click();
    await page.getByRole("checkbox", { name: "Saab", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /^Salvage yard/ }).click();
    await page
      .getByRole("checkbox", { name: "Turso-only yard", exact: true })
      .waitFor();
    expect(
      (await requestLog(page)).filter(({ params }) => params.hitsPerPage === 0),
    ).toEqual([]);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a signed-in free account stops after the first 24 results", async () => {
  const { page } = await open("q=pagination&fixturePlan=free");
  try {
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    await page.evaluate(() => {
      document.documentElement.dataset.searchQueryLog = "[]";
      window.scrollTo(0, document.body.scrollHeight);
    });
    await page
      .getByRole("heading", {
        name: "Upgrade to Lite to see every result.",
        exact: true,
      })
      .waitFor();
    expect(
      await page.getByRole("link", { name: "Create Free Account" }).count(),
    ).toBe(0);
    expect(
      (await requestLog(page)).filter(({ params }) => (params.page ?? 0) > 0),
    ).toEqual([]);
    expect(
      await page.locator("h3").filter({ hasText: "Pagination Car" }).count(),
    ).toBe(24);
  } finally {
    await closePage(page);
  }
}, 30_000);

for (const [state, message] of [
  ["pending", "Loading filter suggestions…"],
  ["failed", "Filter suggestions could not load"],
] as const) {
  test(`filter bars say when their options are ${state}`, async () => {
    const { page } = await open(`q=toyota&fixtureOptions=${state}`);
    try {
      await page.getByRole("heading", { name: "2011 Toyota Venza" }).waitFor();
      await page.getByRole("button", { name: /^Filters/ }).click();
      await page.getByRole("button", { name: /^Make/ }).click();
      await page.getByText(message).waitFor();
      expect(
        await page.getByText("You can still type values to add them.").count(),
      ).toBe(0);
      if (state === "failed")
        await page
          .getByRole("button", { name: "Retry loading filters" })
          .waitFor();
    } finally {
      await closePage(page);
    }
  }, 30_000);
}
