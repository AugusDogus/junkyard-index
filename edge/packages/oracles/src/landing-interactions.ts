import { equal, ok } from "node:assert/strict";
import { join } from "node:path";
import type { MapYard } from "@junkyard-index/inventory/landing-page";
import type { Browser, Page } from "playwright-core";

const origin = "http://candidate.test";

async function loadAssets(page: Page, dist: string, location: { lat: number; lng: number } | null) {
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (request.resourceType() === "image" && url.origin !== origin)
      return route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"></svg>',
      });

    if (url.origin !== origin) return route.abort();

    if (url.pathname === "/api/visitor-location") return route.fulfill({ json: { location } });

    if (url.pathname === "/api/map/location-preference") return route.fulfill({ json: null });

    if (url.pathname === "/api/dashboard/viewer") return route.fulfill({ json: { kind: "guest" } });

    if (url.pathname === "/search")
      return route.fulfill({ contentType: "text/html", body: "<title>Search destination</title>" });

    const path =
      url.pathname === "/" || url.pathname === "/map"
        ? join(url.pathname, "index.html")
        : url.pathname;

    const file = Bun.file(join(dist, path));

    if (!(await file.exists())) return route.abort();

    return route.fulfill({ contentType: file.type, body: Buffer.from(await file.arrayBuffer()) });
  });
}

async function skipMap(page: Page) {
  const link = page.getByRole("link", { name: "Skip map", exact: true });
  await link.focus();
  await link.press("Enter");
  const target = page.locator("#recent-vehicles");

  equal(await target.count(), 1);
  ok(await target.evaluate((node) => node === document.activeElement));
  await page.keyboard.press("Tab");
  ok(
    await page.locator("#yards").evaluate((map) => {
      const focus = document.activeElement;

      return (
        focus &&
        !map.contains(focus) &&
        (map.compareDocumentPosition(focus) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      );
    }),
  );
}

async function mapInteractions(page: Page, mobile: boolean, expected: MapYard) {
  await page.waitForFunction(() =>
    document.querySelector("astro-island[component-export='YardMap']:not([ssr])"),
  );
  await skipMap(page);
  const filter = page.getByLabel("Find a yard by name, city, or state abbreviation");

  if (mobile) {
    equal(await filter.isVisible(), false);
    await page.getByRole("button", { name: "Browse", exact: true }).click();
    equal(await filter.evaluate((node) => getComputedStyle(node).fontSize), "16px");
  }

  const list = page.getByRole("list", { name: "Yard directory results" });
  const first = list.getByRole("listitem").first();
  const population = Number(await first.getAttribute("aria-setsize"));
  ok(population > 0);
  const name = expected.name;
  await first.getByTitle(name, { exact: true }).waitFor();
  await filter.fill("nonexistentyardzzzz");
  await list.getByText("No yards match.", { exact: false }).waitFor();
  await filter.fill(name);
  const choice = list.getByRole("button").first();
  await choice.click();
  const close = page.getByRole("button", { name: "Close yard details" });
  await close.waitFor();

  const google = await page
    .locator("#yards a[href*='google.com/maps/dir']")
    .first()
    .getAttribute("href");

  const apple = await page.locator("#yards a[href*='maps.apple.com']").first().getAttribute("href");
  ok(google && apple);
  await page.waitForURL((url) => url.searchParams.has("yard"));
  const selected = page.url();
  await page.reload();
  await close.waitFor();
  await close.click();
  await page.waitForURL((url) => !url.searchParams.has("yard"));
  const previousView = new URL(page.url()).searchParams.get("at");
  await page.getByRole("button", { name: "Zoom in", exact: true }).click();
  await page.waitForURL(
    (url) => url.searchParams.has("at") && url.searchParams.get("at") !== previousView,
  );
  await page.goto(selected);
  await close.waitFor();
  await page.goto(origin + "/search");
  await page.goBack();
  await close.waitFor();
  await page.goForward();
  equal(new URL(page.url()).pathname, "/search");

  return population;
}

export async function checkLandingInteractions(
  browser: Browser,
  dist: string,
  mobile: boolean,
  recorded: readonly [MapYard, ...MapYard[]],
) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: mobile ? "reduce" : "no-preference",
    serviceWorkers: "block",
  });

  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  try {
    const first = recorded[0];

    const nearest = mobile
      ? recorded.find((yard) => yard.lat !== first.lat && yard.lng !== first.lng)
      : first;

    ok(nearest);
    await loadAssets(page, dist, mobile ? { lat: nearest.lat, lng: nearest.lng } : null);
    await page.goto(origin + "/map");
    const yards = await mapInteractions(page, mobile, nearest);
    equal(yards, recorded.length);

    if (!mobile) {
      const saved = recorded.find((yard) => yard.lat !== first.lat && yard.lng !== first.lng);
      ok(saved);
      const list = page.getByRole("list", { name: "Yard directory results" });
      const firstYard = list.getByRole("listitem").first();
      await page.evaluate((yard) => {
        localStorage.setItem(
          "junkyard-index:location-preference",
          JSON.stringify({
            mode: "zip",
            zipCode: "10001",
            lat: yard.lat,
            lng: yard.lng,
          }),
        );
      }, first);
      await page.route("**/api/map/location-preference", (route) =>
        route.fulfill({ json: { origin: { lat: saved.lat, lng: saved.lng } } }),
      );
      await page.goto(origin + "/map");
      await firstYard.getByTitle(saved.name, { exact: true }).waitFor();
    }

    await page.goto(origin);
    // The home page's map hydrates once it is near the screen.
    await page.waitForFunction(
      () => !document.querySelector("astro-island[ssr]:not([component-export='HomeYardMap'])"),
    );
    equal(await page.locator(".yard-map-pin").count(), 0);
    await page.locator(".yard-map").scrollIntoViewIfNeeded();
    await page.waitForFunction(() => !document.querySelector("astro-island[ssr]"));
    await skipMap(page);
    const cards = page.locator("#recent-vehicles .recent-vehicles a");
    const arrivals = await cards.count();
    ok(arrivals > 1);
    const pause = page.getByRole("button", { name: "Pause recent vehicles" });

    if (mobile) {
      equal(
        await page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches),
        true,
      );
      await pause.waitFor({ state: "detached", timeout: 5000 });
    } else {
      await pause.click();
      const play = page.getByRole("button", { name: "Play recent vehicles" });
      equal(await play.getAttribute("aria-pressed"), "true");
      await play.click();
      equal(await pause.getAttribute("aria-pressed"), "false");
    }

    const faq = page.locator("details").first();
    await faq.locator("summary").click();
    equal(await faq.evaluate((node) => node.hasAttribute("open")), true);
    await page.locator("#home-search").fill("  Chevy Tahoe  ");
    await page.locator("#home-search").press("Enter");
    await page.waitForURL(
      (url) => url.pathname === "/search" && url.searchParams.get("q") === "Chevy Tahoe",
    );
    equal(errors.length, 0, errors.join("\n"));

    return { yards, arrivals, hydrationErrors: errors.length };
  } finally {
    await page.close();
  }
}
