import { expect, test } from "bun:test";
import { z } from "zod";
import { closePage } from "./browser-page";
import {
  requestLog,
  analyticsEvents,
  open,
  scrollToEnd,
  useSearchShell,
} from "./search-shell-page";

useSearchShell();

for (const [label, query] of [
  ["a plan that is still loading", "q=pagination&fixturePlan=pending"],
  [
    "a just-paid account while checkout confirms",
    "q=pagination&fixturePlan=free&subscription=success",
  ],
] as const) {
  test(`${label} stays on the first page without an upgrade prompt`, async () => {
    const { page } = await open(query);
    try {
      await page
        .getByText("Showing 24 of 96 vehicles", { exact: true })
        .waitFor();
      await scrollToEnd(page);
      await page.waitForTimeout(500);
      expect(
        await page
          .getByRole("heading", {
            name: "Upgrade to Lite to see every result.",
          })
          .count(),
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
}

test("a plan lookup that fails stays on the first page and asks for a refresh", async () => {
  const { page } = await open("q=pagination&fixturePlan=unavailable");
  try {
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    await scrollToEnd(page);
    await page
      .getByRole("heading", { name: "Your plan could not be confirmed." })
      .waitFor();
    expect(
      await page
        .getByRole("heading", { name: "Upgrade to Lite to see every result." })
        .count(),
    ).toBe(0);
    expect(
      (await requestLog(page)).filter(({ params }) => (params.page ?? 0) > 0),
    ).toEqual([]);
  } finally {
    await closePage(page);
  }
}, 30_000);

for (const [label, query, reason] of [
  ["a visitor", "q=pagination&fixtureGuest=1", "visitor"],
  ["a free account", "q=pagination&fixturePlan=free", "free_plan"],
  ["a plan still loading", "q=pagination&fixturePlan=pending", null],
  [
    "a checkout still confirming",
    "q=pagination&fixturePlan=free&subscription=success",
    null,
  ],
  ["a failed plan lookup", "q=pagination&fixturePlan=unavailable", null],
] as const) {
  test(`result_cap_reached for ${label}: ${reason ?? "not sent"}`, async () => {
    const { page } = await open(query);
    try {
      await page
        .getByText("Showing 24 of 96 vehicles", { exact: true })
        .waitFor();
      if (query.includes("fixturePlan=unavailable"))
        await page
          .getByRole("heading", { name: "Your plan could not be confirmed." })
          .waitFor();
      // Let the capped search's effects run before reading the events.
      await page.waitForTimeout(1000);
      const events = await analyticsEvents(page, "result_cap_reached");
      expect(events.map(({ properties }) => properties.cap_reason)).toEqual(
        reason === null ? [] : [reason],
      );
    } finally {
      await closePage(page);
    }
  }, 30_000);
}

test("the shipped client meters searches and page-view ends report them", async () => {
  const { page } = await open("q=pagination");
  try {
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    await page.evaluate(() =>
      window.scrollTo(0, document.body.scrollHeight - innerHeight),
    );
    await page
      .getByText("Showing 48 of 96 vehicles", { exact: true })
      .waitFor();
    // A client navigation ends the page view through Next's hook.
    await page.evaluate(() => {
      const hook: unknown = Reflect.get(window, "fixtureRouterTransitionStart");
      if (typeof hook === "function") hook(location.href, "push");
    });
    const [navigation] = await analyticsEvents(page, "search_queries_metered");
    expect(navigation?.properties).toMatchObject({ path: "/search" });
    expect(Number(navigation?.properties.requests)).toBeGreaterThanOrEqual(1);
    expect(Number(navigation?.properties.queries)).toBeGreaterThanOrEqual(1);
    // Hiding the page ends the next page view.
    await page.getByRole("searchbox").fill("pagination2");
    await page.getByRole("searchbox").press("Enter");
    await page.waitForFunction(
      () => new URL(location.href).searchParams.get("q") === "pagination2",
    );
    await page.waitForTimeout(300);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    expect(await analyticsEvents(page, "search_queries_metered")).toHaveLength(
      2,
    );
  } finally {
    await closePage(page);
  }
}, 30_000);

for (const [label, query, key] of [
  ["a visitor", "q=pagination&fixtureGuest=1", "fixture-free-key"],
  ["a paid account", "q=pagination", "fixture-full-key"],
] as const) {
  test(`${label} searches with the key the server minted for its plan`, async () => {
    const { page } = await open(query);
    try {
      await page
        .getByText("Showing 24 of 96 vehicles", { exact: true })
        .waitFor();
      // Hydration serves the server's results, so search anew in the browser.
      await page.getByRole("searchbox").fill("pagination2");
      await page.getByRole("searchbox").press("Enter");
      await page.waitForFunction(
        () => (document.documentElement.dataset.searchRequests ?? "0") !== "0",
      );
      expect(
        await page.evaluate(
          () => document.documentElement.dataset.searchApiKey,
        ),
      ).toBe(key);
    } finally {
      await closePage(page);
    }
  }, 30_000);
}

test("a paid page whose key the server minted free stays on the first page", async () => {
  const { page } = await open("q=pagination&fixtureKeyTier=free");
  try {
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    await scrollToEnd(page);
    await page
      .getByRole("heading", { name: "Your plan could not be confirmed." })
      .waitFor();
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

test("a just-paid page replaces its rendered free key and browses every page", async () => {
  const { page } = await open(
    "q=pagination&fixtureKeyTier=free&fixtureRenewedTier=full",
  );
  try {
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    // The paid key is fetched without a search; once it lands, the cap
    // lifts and scrolling loads the next page with it.
    const more = page.getByText("Showing 48 of 96 vehicles", { exact: true });
    for (
      let attempt = 0;
      attempt < 20 && (await more.count()) === 0;
      attempt++
    ) {
      await page.evaluate(() =>
        window.scrollTo(0, document.body.scrollHeight - innerHeight),
      );
      await page.waitForTimeout(250);
    }
    await more.waitFor();
    expect(
      await page.evaluate(() => document.documentElement.dataset.searchApiKey),
    ).toBe("fixture-fetched-key");
    expect(
      await page
        .getByRole("heading", { name: "Your plan could not be confirmed." })
        .count(),
    ).toBe(0);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a blocked backend fails the search once without fetching a new key", async () => {
  const { page } = await open("q=pagination&fixtureGuest=1");
  const keyRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/search-key")
      keyRequests.push(request.url());
  });
  try {
    await page.getByRole("searchbox").fill("blocked");
    await page.getByRole("searchbox").press("Enter");
    await page.getByText("Yard pages still work.").waitFor();
    await page.waitForTimeout(500);
    // A blocked app or exhausted quota is not the key's fault.
    expect(keyRequests).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.dataset.blockedSearches,
      ),
    ).toBe("1");
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a key Algolia refuses is replaced once and the search retried", async () => {
  const { page } = await open(
    "q=pagination&fixtureGuest=1&fixtureKey=rejected",
  );
  try {
    // Record if the search ever shows its error state, even briefly.
    await page.evaluate(() => {
      new MutationObserver(() => {
        if (
          document.body.innerText.includes("Search is temporarily unavailable")
        )
          document.documentElement.dataset.sawSearchError = "1";
      }).observe(document.body, { childList: true, subtree: true });
    });
    await page.getByRole("searchbox").fill("pagination2");
    await page.getByRole("searchbox").press("Enter");
    await page.waitForFunction(
      () =>
        document.documentElement.dataset.searchApiKey === "fixture-fetched-key",
    );
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    expect(
      await page.evaluate(
        () => document.documentElement.dataset.rejectedSearches,
      ),
    ).toBe("1");
    await page.waitForTimeout(300);
    expect(
      await page.evaluate(
        () => document.documentElement.dataset.sawSearchError ?? null,
      ),
    ).toBeNull();
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a renewed key that hides meeks filters the next search and drops it from the picker", async () => {
  const { page } = await open(
    "q=pagination&fixtureKey=rejected&fixtureRenewedHidden=meeks",
  );
  const openSourcesPicker = async () => {
    const picker = page.getByRole("button", { name: /^Inventory sources/ });
    if (!(await picker.isVisible()))
      await page.getByRole("button", { name: /^Filters/ }).click();
    await picker.click();
  };
  const meeksOption = () =>
    page.getByRole("checkbox", { name: "Meeks Pic-N-Pull", exact: true });
  const sentFilters = async (query: string) =>
    z
      .array(
        z.object({
          params: z.object({
            query: z.string().optional(),
            filters: z.string().optional(),
          }),
        }),
      )
      .parse(
        JSON.parse(
          await page.evaluate(
            () => document.documentElement.dataset.searchQueryLog ?? "[]",
          ),
        ),
      )
      .filter(({ params }) => params.query === query)
      .map(({ params }) => params.filters ?? "");
  const search = async (query: string) => {
    await page.getByRole("searchbox").fill(query);
    await page.getByRole("searchbox").press("Enter");
  };
  try {
    // The rendered key hides nothing, so the picker offers meeks.
    await openSourcesPicker();
    await meeksOption().waitFor();
    await page.keyboard.press("Escape");
    await meeksOption().waitFor({ state: "detached" });

    // Algolia refuses the rendered key; the renewed one hides meeks.
    await search("pagination2");
    await page.waitForFunction(
      () =>
        document.documentElement.dataset.searchApiKey === "fixture-fetched-key",
    );
    // The retried search was built before the renewal.
    expect(await sentFilters("pagination2")).not.toContainEqual(
      expect.stringContaining('NOT source:"meeks"'),
    );

    await search("pagination3");
    await page.waitForFunction(() =>
      (document.documentElement.dataset.searchQueryLog ?? "").includes(
        '"query":"pagination3"',
      ),
    );
    const next = await sentFilters("pagination3");
    expect(next.length).toBeGreaterThan(0);
    for (const filters of next) expect(filters).toContain('NOT source:"meeks"');

    await openSourcesPicker();
    await page
      .getByRole("checkbox", { name: "Pick Your Part (PYP)", exact: true })
      .waitFor();
    expect(await meeksOption().count()).toBe(0);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("search loads and searches when the page arrives without a usable key", async () => {
  const errors: string[] = [];
  const { page } = await open("q=pagination&fixtureGuest=1&fixtureKey=expired");
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.getByRole("searchbox").fill("pagination2");
    await page.getByRole("searchbox").press("Enter");
    await page.waitForFunction(
      () =>
        document.documentElement.dataset.searchApiKey === "fixture-fetched-key",
    );
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    expect(errors).toEqual([]);
  } finally {
    await closePage(page);
  }
}, 30_000);
