import { expect, test } from "bun:test";
import { closePage } from "./browser-page";
import {
  requestLog,
  open,
  searchCallsDuring,
  phoenixZip,
  pickSort,
  openFilterPanel,
  navigations,
  useSearchShell,
} from "./search-shell-page";

useSearchShell();

test("Clear all writes one URL and sends one search", async () => {
  const { page } = await open(
    "q=volvo+240&minYear=1963&maxYear=2000&yardTypes%5B%5D=all&sort=oldest&arrivalWindow%5B%5D=7d&radius=50",
    1440,
    900,
    { storedLocation: phoenixZip },
  );
  try {
    await page.evaluate(() => {
      const writes: string[] = [];
      Reflect.set(window, "urlWrites", writes);
      // Outermost, so it sees every write the page makes.
      for (const method of ["pushState", "replaceState"] as const) {
        const write = window.history[method];
        window.history[method] = (...args) => {
          writes.push(String(args[2]));
          write.apply(window.history, args);
        };
      }
    });
    const length = await page.evaluate(() => history.length);
    const clear = await searchCallsDuring(page, () =>
      page
        .getByRole("group", { name: "Active filters" })
        .getByRole("button", { name: "Clear all", exact: true })
        .click(),
    );
    expect(clear.calls).toBe(1);
    expect(await page.evaluate(() => history.length)).toBe(length + 1);
    // Every history call (the write, and Next's own write-back as it
    // commits) carries the one cleared URL.
    const writes = await page.evaluate(() => {
      const written: unknown = Reflect.get(window, "urlWrites");
      return Array.isArray(written) ? written.map(String) : [];
    });
    expect(writes.length).toBeGreaterThan(0);
    expect([
      ...new Set(
        writes.map((url) => new URL(url, page.url()).searchParams.toString()),
      ),
    ]).toEqual([new URLSearchParams("q=volvo 240&sort=oldest").toString()]);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a VIN to words and back searches only the new mode", async () => {
  const { page } = await open("q=1FADP3F29FL123456");
  const modes = (requests: Awaited<ReturnType<typeof requestLog>>) =>
    requests.map(({ params }) => params.query ?? "");
  try {
    const box = page.getByRole("searchbox").first();
    const words = await searchCallsDuring(
      page,
      async () => {
        await box.fill("civic");
        await box.press("Enter");
      },
      1200,
    );
    expect(words.calls).toBe(1);
    expect(new Set(modes(words.requests))).toEqual(new Set(["civic"]));
    expect(new URL(page.url()).searchParams.get("q")).toBe("civic");
    // Back and Forward return to searches already run, answered from cache.
    const back = await searchCallsDuring(
      page,
      async () => {
        await page.goBack();
      },
      1200,
    );
    expect(back.calls).toBeLessThanOrEqual(1);
    expect(modes(back.requests).filter((query) => query !== "")).toEqual([]);
    expect(new URL(page.url()).searchParams.get("q")).toBe("1FADP3F29FL123456");
    expect(await box.inputValue()).toBe("1FADP3F29FL123456");
    const forward = await searchCallsDuring(
      page,
      async () => {
        await page.goForward();
      },
      1200,
    );
    expect(forward.calls).toBeLessThanOrEqual(1);
    expect(
      modes(forward.requests).filter((query) => query !== "civic"),
    ).toEqual([]);
    expect(await box.inputValue()).toBe("civic");
    const vin = await searchCallsDuring(
      page,
      async () => {
        await box.fill("1fadp3f29fl12345*");
        await box.press("Enter");
      },
      1200,
    );
    expect(vin.calls).toBe(1);
    expect(new Set(modes(vin.requests))).toEqual(new Set([""]));
    expect(new URL(page.url()).searchParams.get("q")).toBe("1FADP3F29FL12345*");
  } finally {
    await closePage(page);
  }
}, 30_000);

// A saved search opens through Next's router while the search is running;
// the fixture's router takes any write it did not make as that navigation.
test("a saved search opened while searching updates the search, and Back restores it", async () => {
  const { page } = await open("q=volvo&sort=oldest");
  try {
    const chips = page.getByRole("group", { name: "Active filters" });
    const length = await page.evaluate(() => history.length);
    const opened = await searchCallsDuring(page, () =>
      page.evaluate(() =>
        history.pushState(
          null,
          "",
          "/search?q=Volvo&yardTypes=all&minYear=1963&maxYear=2000&sort=newest",
        ),
      ),
    );
    expect(opened.calls).toBe(1);
    expect(opened.requests[0]).toMatchObject({
      indexName: "vehicles_newest",
      params: { query: "Volvo" },
    });
    expect(await page.getByRole("searchbox").inputValue()).toBe("Volvo");
    expect(await chips.getByRole("button", { name: /^Remove / }).count()).toBe(
      2,
    );
    // Nothing rewrites the opened URL into a second entry.
    expect(await page.evaluate(() => history.length)).toBe(length + 1);
    const back = await searchCallsDuring(page, async () => {
      await page.goBack();
    });
    expect(back.calls).toBeLessThanOrEqual(1);
    for (const request of back.requests)
      expect(request).toMatchObject({
        indexName: "vehicles_oldest",
        params: { query: "volvo" },
      });
    expect(await page.getByRole("searchbox").inputValue()).toBe("volvo");
    expect(await chips.count()).toBe(0);
  } finally {
    await closePage(page);
  }
}, 30_000);

// A Next Link to a URL with the same search (here, dropping a campaign tag)
// ends that navigation without a search change; later refines still write.
test("refines after a link to the same search still write the URL", async () => {
  const { page } = await open(
    `utm_source=newsletter&fixtureLinkTo=${encodeURIComponent("/search")}`,
  );
  try {
    await page.getByRole("link", { name: "Fixture link", exact: true }).click();
    await page.waitForFunction(() => location.search === "");
    const length = await page.evaluate(() => history.length);
    const sort = await searchCallsDuring(page, () =>
      pickSort(page, "Oldest First"),
    );
    expect(sort.calls).toBe(1);
    expect(new URL(page.url()).searchParams.get("sort")).toBe("oldest");
    expect(await page.evaluate(() => history.length)).toBe(length + 1);
    await openFilterPanel(page);
    await page
      .getByRole("button", { name: "Last 24 hours", exact: true })
      .click();
    await page.waitForFunction(() =>
      new URLSearchParams(location.search).has("arrivalWindow[]"),
    );
    expect(new URL(page.url()).searchParams.getAll("arrivalWindow[]")).toEqual([
      "24h",
    ]);
    expect(new URL(page.url()).searchParams.get("sort")).toBe("oldest");
  } finally {
    await closePage(page);
  }
}, 30_000);

// Next drops a pending navigation when a newer one starts. A newer one to
// this same URL leaves the page here, so refines must write again.
test("refines after a pending link is superseded by a link to this URL still write the URL", async () => {
  const { page } = await open(
    `utm_source=newsletter&fixtureLinks=1&fixtureLinkTo=${encodeURIComponent("/search")}`,
  );
  try {
    await page.getByRole("link", { name: "Fixture link", exact: true }).click();
    await page.waitForFunction(() => location.search === "");
    await page.waitForTimeout(300);
    await page.getByRole("link", { name: "Pricing link", exact: true }).click();
    await page.getByRole("link", { name: "Fixture link", exact: true }).click();
    await page.waitForTimeout(400);
    expect(
      (await navigations(page)).map((navigation) => navigation.href),
    ).toEqual([
      "http://shared-search.test/search",
      "http://shared-search.test/search",
    ]);
    const length = await page.evaluate(() => history.length);
    const sort = await searchCallsDuring(page, () =>
      pickSort(page, "Oldest First"),
    );
    expect(sort.calls).toBe(1);
    expect(new URL(page.url()).searchParams.get("sort")).toBe("oldest");
    expect(await page.evaluate(() => history.length)).toBe(length + 1);
    await openFilterPanel(page);
    const window = await searchCallsDuring(page, () =>
      page.getByRole("button", { name: "Last 7 days", exact: true }).click(),
    );
    expect(window.calls).toBe(1);
    expect(new URL(page.url()).searchParams.getAll("arrivalWindow[]")).toEqual([
      "7d",
    ]);
  } finally {
    await closePage(page);
  }
}, 30_000);

// The server renders the new page with its own clock, which the window
// filter reads; the search must not run the old window with it.
test("a link that drops the window searches once, without the window", async () => {
  const { page } = await open(
    `q=saab&arrivalWindow%5B%5D=7d&fixtureLinkTo=${encodeURIComponent("/search?q=saab")}`,
  );
  try {
    const link = await searchCallsDuring(page, async () => {
      // Later than the server render, so its clock differs.
      await page.waitForTimeout(1100);
      await page
        .getByRole("link", { name: "Fixture link", exact: true })
        .click();
    });
    expect(new URL(page.url()).searchParams.toString()).toBe("q=saab");
    expect(link.calls).toBe(1);
    const filters = await page.evaluate(() => {
      const log: unknown = JSON.parse(
        document.documentElement.dataset.searchQueryLog ?? "[]",
      );
      return Array.isArray(log) ? JSON.stringify(log) : "";
    });
    expect(filters).not.toContain("availableDateTs");
  } finally {
    await closePage(page);
  }
}, 30_000);
