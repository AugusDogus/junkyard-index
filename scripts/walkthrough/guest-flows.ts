import type { FlowFn, Walk } from "./harness";
import {
  checkFraming,
  checkZoomGestures,
  heldPinch,
  instrumentMarkers,
  openMap,
  wheelZoom,
} from "./map";
import {
  cardTitles,
  checkFormFontSizes,
  checkHeaderPinned,
  checkNoSideScroll,
  checkPressOutsideCloses,
  clipReport,
  coverReport,
  historyLength,
  historyLog,
  probeChrome,
  queryOf,
  scrollTo,
  searchbox,
  settle,
  submitSearch,
  waitForResults,
} from "./probes";

/** Fails the walk early when a page answers with an error or the firewall's challenge. */
async function open(walk: Walk, path: string, label: string) {
  const response = await walk.page.goto(walk.url(path), { waitUntil: "load" });
  const status = response?.status() ?? 0;
  const challenged = await walk.page
    .getByText(
      /Security Checkpoint|verify you are human|Checking your browser/i,
    )
    .count();
  walk.check(
    `${label} loads`,
    status > 0 && status < 400 && challenged === 0,
    challenged > 0
      ? `HTTP ${status}, served the firewall challenge`
      : `HTTP ${status}`,
  );
  return status;
}

const home: FlowFn = async (walk) => {
  await open(walk, "/", "homepage");
  await walk.page.locator("h1").first().waitFor();
  await settle(walk.page, 800);
  await walk.step("home-top");
  checkHeaderPinned(walk, "on load", await probeChrome(walk.page));
  if (walk.iPhoneWebKit) await checkFormFontSizes(walk, "on the homepage");
  await checkNoSideScroll(walk, "on the homepage");
  await scrollTo(walk.page, 1200);
  await walk.step("home-scrolled");
  checkHeaderPinned(
    walk,
    "after scrolling the homepage",
    await probeChrome(walk.page),
  );
  const hasMap = await walk.page.locator(".yard-map").count();
  walk.check(
    "homepage shows the yard map",
    hasMap > 0,
    `${hasMap} .yard-map elements`,
  );
};

const map: FlowFn = async (walk) => {
  await walk.context.addInitScript(instrumentMarkers);
  await openMap(walk, "/map");
  await checkFraming(walk);
  const { page } = walk;
  // Playwright WebKit has no CDP for a held pinch, and its Linux WPE build
  // draws the marker canvas at the wrong scale, so zoom checks stay on Chromium.
  if (walk.iPhoneWebKit) return;
  if (walk.device === "phone") {
    await checkZoomGestures(walk, [
      { name: "pinch-in", run: () => heldPinch(walk, 30, 70) },
      { name: "pinch-out", run: () => heldPinch(walk, 80, 40) },
      {
        name: "zoom-in-tap",
        run: () =>
          page.getByRole("button", { name: "Zoom in", exact: true }).tap(),
      },
      {
        name: "zoom-out-tap",
        run: () =>
          page.getByRole("button", { name: "Zoom out", exact: true }).tap(),
      },
    ]);
  } else {
    const box = await page.locator(".yard-map").boundingBox();
    if (box) await page.mouse.click(box.x + box.width / 2, box.y + 12);
    await checkZoomGestures(walk, [
      { name: "wheel-in", run: () => wheelZoom(walk, -300) },
      { name: "wheel-out", run: () => wheelZoom(walk, 300) },
      {
        name: "zoom-in-button",
        run: () =>
          page.getByRole("button", { name: "Zoom in", exact: true }).click(),
      },
      {
        name: "zoom-out-button",
        run: () =>
          page.getByRole("button", { name: "Zoom out", exact: true }).click(),
      },
    ]);
  }
};

const search: FlowFn = async (walk) => {
  const { page } = walk;
  await open(walk, "/search", "search page");
  await searchbox(page).waitFor();
  await settle(page, 800);
  await walk.step("search-empty");
  if (walk.iPhoneWebKit) await checkFormFontSizes(walk, "on /search");
  const before = Date.now();
  await submitSearch(page, "honda civic");
  await walk.step("search-results");
  const titles = await cardTitles(page);
  const queries = walk
    .queriesSince(before)
    .filter((query) => query.query === "honda civic" && query.hitsPerPage > 0);
  walk.check(
    "typing and submitting searches",
    queryOf(page.url()) === "honda civic" && queries.length > 0,
    `URL q=${JSON.stringify(queryOf(page.url()))}; ${queries.length} result searches for "honda civic" reached the mock`,
  );
  walk.check(
    "results match the search",
    titles.length > 0 &&
      titles.every((title) => /honda/i.test(title) && /civic/i.test(title)),
    `${titles.length} cards: ${titles.slice(0, 3).join(" | ")}`,
  );
  await checkNoSideScroll(walk, "on search results");

  const card = page.locator("main article[aria-label]").first();
  // The photo can still be downloading when the card first renders (seen on
  // the phone viewport); give it time to settle before reading its state.
  await card
    .locator("img")
    .first()
    .evaluate(
      (image) =>
        image instanceof HTMLImageElement && !image.complete
          ? new Promise<void>((resolve) => {
              image.addEventListener("load", () => resolve(), { once: true });
              image.addEventListener("error", () => resolve(), { once: true });
              setTimeout(resolve, 10_000);
            })
          : undefined,
      undefined,
      { timeout: 5_000 },
    )
    .catch(() => undefined);
  const cardFacts = await card.evaluate((element) => {
    const link = element.querySelector("a[target=_blank]");
    const image = element.querySelector("img");
    const box = element.getBoundingClientRect();
    return {
      title: element.getAttribute("aria-label"),
      href: link?.getAttribute("href") ?? null,
      imageLoaded:
        image instanceof HTMLImageElement
          ? image.complete && image.naturalWidth > 0
          : null,
      fits: box.left >= -0.5 && box.right <= window.innerWidth + 0.5,
      text: element.textContent?.replace(/\s+/g, " ").slice(0, 200) ?? "",
    };
  });
  await card
    .screenshot({ path: `${walk.dir}/vehicle-card.png` })
    .catch(() => undefined);
  walk.check(
    "vehicle card shows title, photo, yard link and fits",
    !!cardFacts.title &&
      !!cardFacts.href &&
      /^https?:/.test(cardFacts.href) &&
      cardFacts.imageLoaded !== false &&
      cardFacts.fits,
    `title ${JSON.stringify(cardFacts.title)}, link ${cardFacts.href}, photo loaded ${cardFacts.imageLoaded}, fits ${cardFacts.fits}`,
    cardFacts,
    [`${walk.dir}/vehicle-card.png`],
  );

  await scrollTo(page, 900);
  await walk.step("search-scrolled");
  checkHeaderPinned(walk, "after scrolling results", await probeChrome(page));
};

const sort: FlowFn = async (walk) => {
  const { page } = walk;
  await open(walk, "/search?q=honda", "search page");
  await waitForResults(page);
  if (walk.iPhoneWebKit) {
    await page.getByRole("combobox", { name: /^Sort vehicles/ }).tap();
    const listbox = page.getByRole("listbox");
    await listbox.waitFor();
    await settle(page, 400);
    await checkPressOutsideCloses(walk, listbox, "Sort");
  }
  await scrollTo(page, 900);
  const before = await probeChrome(page);
  await page.getByRole("combobox", { name: /^Sort vehicles/ }).click();
  await page.getByRole("listbox").waitFor();
  await settle(page, 500);
  await walk.step("sort-open-after-scroll");
  checkHeaderPinned(
    walk,
    "with Sort open after scrolling",
    await probeChrome(page),
    before,
  );
  const since = Date.now();
  await page.getByRole("option", { name: "Oldest First", exact: true }).click();
  await page
    .waitForFunction(
      () => new URL(location.href).searchParams.get("sort") === "oldest",
      null,
      { timeout: 10_000 },
    )
    .catch(() => undefined);
  await waitForResults(page);
  await walk.step("sorted-oldest");
  const oldest = walk
    .queriesSince(since)
    .filter((query) => query.indexName.endsWith("vehicles_oldest"));
  walk.check(
    "choosing a sort updates the URL and searches its replica",
    new URL(page.url()).searchParams.get("sort") === "oldest" &&
      oldest.length > 0,
    `URL sort=${new URL(page.url()).searchParams.get("sort")}; ${oldest.length} searches on vehicles_oldest`,
  );
};

const filters: FlowFn = async (walk) => {
  const { page } = walk;
  await open(walk, "/search?q=honda", "search page");
  await waitForResults(page);
  await scrollTo(page, 900);
  const before = await probeChrome(page);
  if (walk.device === "phone") {
    await page
      .getByRole("button", { name: /^Filters/ })
      .first()
      .click();
    const drawer = page.getByRole("dialog", { name: "Filters" });
    await drawer.waitFor();
    await settle(page, 700);
    await walk.step("filters-drawer-after-scroll");
    if (walk.iPhoneWebKit)
      await checkFormFontSizes(walk, "in the Filters drawer");
    checkHeaderPinned(
      walk,
      "with the Filters drawer open after scrolling",
      await probeChrome(page),
      before,
    );
    await drawer
      .getByRole("button", { name: "Full-service", exact: true })
      .click();
    await settle(page, 600);
    await walk.step("filters-drawer-full-service");
    await drawer.getByRole("button", { name: /^Show/ }).click();
  } else {
    await page
      .locator("button[aria-pressed]")
      .filter({ hasText: /^Filters/ })
      .click();
    const panel = page.getByRole("region", { name: "Filters" });
    await panel.waitFor();
    await settle(page, 500);
    await walk.step("filters-panel-open");
    checkHeaderPinned(
      walk,
      "with the Filters panel open after scrolling",
      await probeChrome(page),
    );
    await panel
      .getByRole("button", { name: "Full-service", exact: true })
      .click();
    await settle(page, 600);
  }
  await page
    .waitForFunction(
      () =>
        new URL(location.href).searchParams
          .getAll("yardTypes[]")
          .includes("full_service"),
      null,
      { timeout: 10_000 },
    )
    .catch(() => undefined);
  await waitForResults(page);
  await walk.step("filtered-full-service");
  const yardTypes = new URL(page.url()).searchParams.getAll("yardTypes[]");
  walk.check(
    "a filter choice reaches the URL",
    yardTypes.includes("full_service"),
    `URL yardTypes[]=${JSON.stringify(yardTypes)}`,
  );
};

const chips: FlowFn = async (walk) => {
  const { page } = walk;
  // Year and yard type are free filters, so guests see both as chips.
  await open(
    walk,
    "/search?q=honda&minYear=2000&maxYear=2015&yardTypes%5B%5D=full_service",
    "search page with filters",
  );
  await waitForResults(page);
  const group = page.getByRole("group", { name: "Active filters" });
  await group.waitFor();
  const chipButtons = group.getByRole("button", { name: /^Remove / });
  const count = await chipButtons.count();
  walk.check("filters show as chips", count >= 2, `${count} chips`);
  const first = chipButtons.first();
  await first.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await settle(page, 300);
  await walk.step("chip-focused");
  const clipped: string[] = [];
  for (let i = 0; i < count; i += 1)
    clipped.push(
      ...(await clipReport(chipButtons.nth(i), 4)),
      ...(await coverReport(chipButtons.nth(i), 3)),
    );
  walk.check(
    "chip outlines are not clipped or covered",
    clipped.length === 0,
    clipped.length === 0
      ? "Each chip keeps 4px clear for its focus outline."
      : [...new Set(clipped)].join("; "),
  );
  if (walk.device === "phone") {
    await page
      .getByRole("button", { name: /^Filters/ })
      .first()
      .click();
    const drawer = page.getByRole("dialog", { name: "Filters" });
    await drawer.waitFor();
    await settle(page, 500);
    await drawer
      .getByRole("button", { name: "Clear all", exact: true })
      .click();
    await settle(page, 400);
    await walk.step("drawer-cleared");
    await drawer.getByRole("button", { name: /^Show/ }).click();
  } else {
    await group.getByRole("button", { name: "Clear all", exact: true }).click();
  }
  const filterParams = () => {
    const params = new URL(page.url()).searchParams;
    return ["yardTypes[]", "minYear", "maxYear"].filter((key) =>
      params.has(key),
    );
  };
  await settle(page, 600);
  const soon = {
    params: filterParams(),
    chips: await page
      .getByRole("group", { name: "Active filters" })
      .getByRole("button", { name: /^Remove (Full-service|.*2000)/ })
      .count(),
  };
  await page.waitForTimeout(3000);
  const later = {
    params: filterParams(),
    chips: await page
      .getByRole("group", { name: "Active filters" })
      .getByRole("button", { name: /^Remove (Full-service|.*2000)/ })
      .count(),
  };
  await walk.step("after-clear-all");
  walk.check(
    "Clear all removes the filters and they stay removed",
    soon.params.length === 0 &&
      later.params.length === 0 &&
      soon.chips === 0 &&
      later.chips === 0,
    `just after: params ${JSON.stringify(soon.params)}, chips ${soon.chips}; 3 s later: params ${JSON.stringify(later.params)}, chips ${later.chips}; URL ${page.url()}`,
    { soon, later, history: await historyLog(page) },
  );
};

const backForward: FlowFn = async (walk) => {
  const { page } = walk;
  await open(walk, "/search", "search page");
  await searchbox(page).waitFor();
  await settle(page, 800);
  const steps: { action: string; url: string; length: number }[] = [];
  const record = async (action: string) =>
    steps.push({ action, url: page.url(), length: await historyLength(page) });
  await record("open");
  await submitSearch(page, "honda civic");
  await record("search honda civic");
  await submitSearch(page, "toyota camry");
  await record("search toyota camry");
  await page.getByRole("combobox", { name: /^Sort vehicles/ }).click();
  await page.getByRole("option", { name: "Oldest First", exact: true }).click();
  await page
    .waitForFunction(
      () => new URL(location.href).searchParams.get("sort") === "oldest",
      null,
      { timeout: 10_000 },
    )
    .catch(() => undefined);
  await waitForResults(page);
  await record("sort oldest");
  await walk.step("history-start");

  const added = steps
    .slice(1)
    .map((entry, i) => entry.length - (steps[i]?.length ?? entry.length));
  walk.check(
    "each search or sort adds at most one history entry",
    added.every((count) => count <= 1),
    steps
      .slice(1)
      .map((entry, i) => `${entry.action}: +${added[i]}`)
      .join(", "),
    steps,
  );

  // Walk back through every state that added an entry, one press each.
  const expected = steps
    .filter((entry, i) => i > 0 && (added[i - 1] ?? 0) > 0)
    .map((entry) => entry.url);
  const trail = [steps[0]?.url ?? "", ...expected];
  const presses: {
    press: string;
    expected: string;
    url: string;
    box: string;
    firstCard: string;
  }[] = [];
  const press = async (direction: "back" | "forward", target: string) => {
    if (direction === "back") await page.goBack({ waitUntil: "commit" });
    else await page.goForward({ waitUntil: "commit" });
    await settle(page, 1500);
    presses.push({
      press: direction,
      expected: target,
      url: page.url(),
      box: await searchbox(page)
        .inputValue()
        .catch(() => ""),
      firstCard: (await cardTitles(page))[0] ?? "",
    });
  };
  for (let i = trail.length - 2; i >= 1; i -= 1)
    await press("back", trail[i] ?? "");
  await walk.step("after-back");
  await press("forward", trail[2] ?? trail[1] ?? "");
  await walk.step("after-forward");
  const wrong = presses.filter(
    (entry) => entry.url !== entry.expected || entry.box !== queryOf(entry.url),
  );
  const staleResults = presses.filter((entry) => {
    const q = queryOf(entry.url);
    const make = q.split(" ")[0] ?? "";
    return make !== "" && !new RegExp(make, "i").test(entry.firstCard);
  });
  walk.check(
    "Back and Forward move one search per press",
    wrong.length === 0,
    presses
      .map(
        (entry) =>
          `${entry.press} -> ${entry.url === entry.expected ? "ok" : `got ${entry.url}, wanted ${entry.expected}`}; box ${JSON.stringify(entry.box)}`,
      )
      .join(" | "),
    { presses, history: await historyLog(page) },
  );
  walk.check(
    "results follow Back and Forward",
    staleResults.length === 0,
    presses
      .map((entry) => `${queryOf(entry.url)} -> ${entry.firstCard}`)
      .join(" | "),
  );
};

const directory: FlowFn = async (walk) => {
  const { page } = walk;
  await open(walk, "/junkyards", "junkyard directory");
  await walk.step("junkyards");
  const followFirst = async (pattern: RegExp, label: string) => {
    const hrefs = await page
      .locator("main a[href]")
      .evaluateAll((links) =>
        links.map((link) => link.getAttribute("href") ?? ""),
      );
    const href = hrefs.find((candidate) => pattern.test(candidate));
    if (!href) {
      walk.check(
        `${label} link exists`,
        false,
        `No link matched ${pattern} on ${page.url()}`,
      );
      return false;
    }
    await page.locator(`main a[href="${href}"]`).first().click();
    await page.waitForURL(
      (url) => url.pathname === new URL(href, page.url()).pathname,
      { timeout: 20_000 },
    );
    await page.locator("h1").first().waitFor();
    await settle(page, 600);
    const challenged = await page
      .getByText(/Security Checkpoint|verify you are human/i)
      .count();
    const heading = (await page.locator("h1").first().textContent()) ?? "";
    await walk.step(label.replaceAll(" ", "-"));
    walk.check(
      `${label} opens`,
      challenged === 0 && heading.trim().length > 0,
      challenged > 0
        ? "Firewall challenge served"
        : `h1 ${JSON.stringify(heading.trim())} at ${page.url()}`,
    );
    return challenged === 0;
  };
  if (!(await followFirst(/^\/junkyards\/[a-z-]+$/, "state page"))) return;
  await checkNoSideScroll(walk, "on a state page");
  if (!(await followFirst(/^\/junkyards\/[a-z-]+\/[a-z0-9-]+$/, "yard page")))
    return;
  await checkNoSideScroll(walk, "on a yard page");
  if (!(await followFirst(/\/make\/[a-z0-9-]+$/, "yard make page"))) return;
  // Yard model pages are linked from the model pages under /cars.
  await open(walk, "/cars", "cars index");
  if (!(await followFirst(/^\/cars\/[a-z0-9-]+$/, "make page"))) return;
  if (!(await followFirst(/^\/cars\/[a-z0-9-]+\/[a-z0-9-]+$/, "model page")))
    return;
  if (
    !(await followFirst(
      /\/make\/[a-z0-9-]+\/model\/[a-z0-9-]+$/,
      "yard model page",
    ))
  )
    return;
  await checkNoSideScroll(walk, "on a yard model page");
};

/** Guest flows, run against the live site. */
export const GUEST_FLOWS: Record<string, FlowFn> = {
  home,
  map,
  search,
  sort,
  filters,
  chips,
  "back-forward": backForward,
  directory,
};
