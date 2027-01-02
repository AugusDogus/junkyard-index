import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { LandingPage } from "@junkyard-index/inventory/landing-page";
import { rewritePricingViewer } from "@junkyard-index/marketing/pricing-edge-viewer";
import type { PricingViewer } from "@junkyard-index/marketing/pricing-plans";
import { yardsFile } from "@junkyard-index/marketing/yards-file";
import { Schema } from "effect";
import { chromium, type Browser, type Page } from "playwright-core";

const ORIGIN = "http://marketing-ui.test";
const MARKETING_DIR = resolve(import.meta.dirname, "../../../../marketing");
const MARKETING_DIST = join(MARKETING_DIR, "dist/client");

const MIME_TYPES = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".woff2", "font/woff2"],
  [".json", "application/json; charset=utf-8"],
]);

const FIXTURE_PHOTO =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><rect width="800" height="400" fill="#262626"/><text x="400" y="210" font-size="32" fill="#a3a3a3" text-anchor="middle" font-family="monospace">DONOR CAR</text></svg>',
  );

const LANDING_FIXTURE = {
  yards: [
    {
      source: "pyp",
      code: "1287",
      name: "LKQ Pick Your Part - Austin",
      city: "Austin",
      state: "TX",
      lat: 30.2672,
      lng: -97.7431,
      vehicleCount: 1420,
      address: "7900 S Congress Ave, Austin, TX 78745",
      phone: "(512) 555-0101",
      email: null,
      path: { href: "/junkyards/texas/lkq-pick-your-part-austin" },
      website: { href: "https://example.test/austin", kind: "provider" },
    },
    {
      source: "row52",
      code: "101",
      name: "Pick-n-Pull - Columbus",
      city: "Columbus",
      state: "OH",
      lat: 39.9612,
      lng: -82.9988,
      vehicleCount: 980,
      address: "2400 Groveport Rd, Columbus, OH 43207",
      phone: "(614) 555-0102",
      email: null,
      path: { href: "/junkyards/ohio/pick-n-pull-columbus" },
      website: { href: "https://example.test/columbus", kind: "provider" },
    },
    {
      source: "pyp",
      code: "1211",
      name: "LKQ Pick Your Part - Ontario",
      city: "Ontario",
      state: "CA",
      lat: 34.0633,
      lng: -117.6509,
      vehicleCount: 1860,
      address: "1100 E Holt Blvd, Ontario, CA 91761",
      phone: "(909) 555-0103",
      email: null,
      path: { href: "/junkyards/california/lkq-pick-your-part-ontario" },
      website: { href: "https://example.test/ontario", kind: "provider" },
    },
    {
      source: "northwest",
      code: "anc",
      name: "Northwest Auto Parts - Anchorage",
      city: "Anchorage",
      state: "AK",
      lat: 61.2181,
      lng: -149.9003,
      vehicleCount: 410,
      address: "500 Post Rd, Anchorage, AK 99501",
      phone: "(907) 555-0104",
      email: null,
      path: { href: "/junkyards/alaska/northwest-auto-parts-anchorage" },
      website: { href: "https://example.test/anchorage", kind: "yard" },
    },
  ],
  recentVehicles: [
    {
      year: 2015,
      make: "Ford",
      model: "F-150",
      source: "pyp",
      locationCode: "1287",
      city: "Austin",
      state: "TX",
      imageUrl: FIXTURE_PHOTO,
      indexedAt: "2026-12-18T12:00:00.000Z",
      lastChecked: null,
      yardHref: "/junkyards/texas/lkq-pick-your-part-austin",
    },
    {
      year: 2012,
      make: "Honda",
      model: "Civic",
      source: "row52",
      locationCode: "101",
      city: "Columbus",
      state: "OH",
      imageUrl: FIXTURE_PHOTO,
      indexedAt: "2026-12-18T11:30:00.000Z",
      lastChecked: "Last checked Dec 13",
      yardHref: "/junkyards/ohio/pick-n-pull-columbus",
    },
  ],
  regions: [
    { name: "Texas", href: "/junkyards/texas", yards: 1 },
    { name: "Ohio", href: "/junkyards/ohio", yards: 1 },
    { name: "California", href: "/junkyards/california", yards: 1 },
    { name: "Alaska", href: "/junkyards/alaska", yards: 1 },
  ],
  chains: [
    { name: "LKQ Pick Your Part", href: "/chains/lkq-pick-your-part", yards: 2 },
    { name: "Pick-n-Pull", href: "/chains/pick-n-pull", yards: 1 },
  ],
};

function findChromium(): string | undefined {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), ".cache", "ms-playwright"),
  ].filter((value): value is string => Boolean(value));

  for (const root of roots) {
    if (!existsSync(root)) continue;

    for (const entry of readdirSync(root).toSorted().toReversed()) {
      for (const candidate of [
        join(root, entry, "chrome-linux64", "chrome"),
        join(root, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
        join(root, entry, "chrome-linux", "chrome"),
      ]) {
        if (existsSync(candidate)) return candidate;
      }
    }
  }

  return undefined;
}

/** Builds the site, and renders the fixture pages the way the Marketing Worker does. */
async function buildMarketingWithFixture(): Promise<() => void> {
  const result = spawnSync("bun", ["run", "build"], { cwd: MARKETING_DIR, stdio: "pipe" });

  if (result.status !== 0)
    throw new Error(
      `Marketing build failed (exit ${result.status ?? 1}):\n${result.stderr.toString()}`,
    );

  const { renderSitePage } = await import("@junkyard-index/marketing/server");
  const inventory = Schema.decodeUnknownSync(LandingPage)(LANDING_FIXTURE);
  const list = yardsFile(inventory.yards);

  const files = [
    ["index.html", await renderSitePage("/", { kind: "landing", inventory, topModels: [] })],
    ["map/index.html", await renderSitePage("/map", { kind: "map", yards: inventory.yards })],
    ["pricing/index.html", await renderSitePage("/pricing", { kind: "pricing", regions: null })],
    [list.path.slice(1), list.body],
  ] as const;

  for (const [name, body] of files) {
    mkdirSync(dirname(join(MARKETING_DIST, name)), { recursive: true });
    writeFileSync(join(MARKETING_DIST, name), body);
  }

  return () => {
    for (const [name] of files) rmSync(join(MARKETING_DIST, name), { force: true });
  };
}

interface MarketingStateCase {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly theme: "dark" | "light";
  readonly viewport: { readonly width: number; readonly height: number };
  /** Serves the page the way the Marketing Worker does for this signed-in visitor. */
  readonly viewer?: PricingViewer;
  readonly prepare?: (page: Page) => Promise<void>;
  readonly check?: (page: Page) => Promise<string[]>;
}

async function showMap(page: Page): Promise<void> {
  await page.locator(".yard-map").first().scrollIntoViewIfNeeded();
  // The home page's map hydrates near the screen; its pins mount after that.
  await page.locator(".yard-map-pin").first().waitFor({ state: "attached" });
}

/** Tiles from more than one zoom mean the server's guessed view was fetched too. */
async function assertOneTileZoom(page: Page): Promise<string[]> {
  await page.waitForTimeout(300);

  const zooms = await tileZooms(page);

  return zooms.length === 1 ? [] : [`map fetched tiles at zooms [${zooms.join(", ")}], not one`];
}

/** A trackpad pinch over a yard zooms by all of its distance, and the yard stays under it. */
async function assertWholePinch(page: Page): Promise<string[]> {
  await showMap(page);
  const pin = page.locator(".yard-map-pin").first();

  const middle = async () => {
    const box = await pin.boundingBox();

    return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null;
  };

  const start = await middle();

  if (!start) return ["the map has no yard to zoom on"];

  // The browser scales wheel distances by pixel density, so read what arrives.
  await page.evaluate(() => {
    document.documentElement.dataset["pinched"] = "0";
    window.addEventListener(
      "wheel",
      ({ deltaY }) => {
        const { dataset } = document.documentElement;
        dataset["pinched"] = String(Number(dataset["pinched"]) - deltaY);
      },
      { capture: true, passive: true },
    );
  });

  const pinch = async () => {
    for (let event = 0; event < 60; event++) {
      await page.mouse.wheel(0, -4);
      await page.waitForTimeout(8);
    }

    await page.waitForTimeout(500);

    return page.evaluate(() => ({
      asked: Number(document.documentElement.dataset["pinched"]) / 150,
      zoom: Number(new URLSearchParams(location.search).get("at")?.split(",")[2]),
    }));
  };

  await page.mouse.move(start.x, start.y);
  await page.keyboard.down("Control");
  const first = await pinch();
  const second = await pinch();
  await page.keyboard.up("Control");

  const asked = second.asked - first.asked;
  const zoomed = second.zoom - first.zoom;
  const end = await middle();
  const drift = end ? Math.hypot(end.x - start.x, end.y - start.y) : Infinity;

  return [
    ...(asked > 0.5 && Math.abs(zoomed - asked) < asked * 0.1
      ? []
      : [`a trackpad pinch zoomed ${zoomed.toFixed(2)} of ${asked.toFixed(2)} levels`]),
    // Pins sit on whole pixels, and zooming magnifies that rounding.
    ...(drift < 5 ? [] : [`the yard under the pointer moved ${drift.toFixed(0)}px`]),
  ];
}

function tileZooms(page: Page): Promise<string[]> {
  return page.evaluate(() => [
    ...new Set(
      performance
        .getEntriesByType("resource")
        .flatMap(({ name }) => /openstreetmap\.org\/(\d+)\//u.exec(name)?.[1] ?? []),
    ),
  ]);
}

async function triggerMapTouchHint(page: Page): Promise<void> {
  await showMap(page);
  await page.waitForTimeout(300);

  await page.evaluate(() => {
    const target =
      document.querySelector(".yard-map .pigeon-overlays")?.parentElement ??
      document.querySelector(".yard-map");

    if (!target) return;

    const r = target.getBoundingClientRect();

    const t1 = new Touch({
      identifier: 1,
      target,
      clientX: r.left + r.width * 0.4,
      clientY: r.top + r.height * 0.4,
    });

    const t2 = new Touch({
      identifier: 1,
      target,
      clientX: r.left + r.width * 0.4,
      clientY: r.top + r.height * 0.65,
    });

    target.dispatchEvent(
      new TouchEvent("touchstart", {
        touches: [t1],
        targetTouches: [t1],
        changedTouches: [t1],
        bubbles: true,
        cancelable: true,
      }),
    );

    target.dispatchEvent(
      new TouchEvent("touchmove", {
        touches: [t2],
        targetTouches: [t2],
        changedTouches: [t2],
        bubbles: true,
        cancelable: true,
      }),
    );
  });

  await page.waitForTimeout(150);
}

async function assertMapTouchHintClear(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const errors: string[] = [];
    const map = document.querySelector(".yard-map");
    const warn = document.querySelector(".yard-map .pigeon-overlay-warning");

    if (!map) return ["missing .yard-map container"];

    if (!warn) return ["missing .pigeon-overlay-warning after single-finger touch"];

    const mr = map.getBoundingClientRect();
    const wr = warn.getBoundingClientRect();

    if (wr.width < 40 || wr.height < 16) {
      errors.push(`map touch warning collapsed (${Math.round(wr.width)}x${Math.round(wr.height)})`);
    }

    const opacity = Number.parseFloat(window.getComputedStyle(warn).opacity);

    if (!Number.isFinite(opacity) || opacity < 0.95) {
      errors.push(`map touch warning too translucent over markers (opacity ${opacity.toFixed(2)})`);
    }

    if (
      wr.left < mr.left + 4 ||
      wr.right > mr.right - 4 ||
      wr.top < mr.top + 4 ||
      wr.bottom > mr.bottom - 4
    ) {
      errors.push(
        `map touch warning clipped outside map (${Math.round(wr.left)}..${Math.round(wr.right)} vs ${Math.round(mr.left)}..${Math.round(mr.right)})`,
      );
    }

    const controls = [
      ...document.querySelectorAll(".yard-map .yard-map-control"),
      ...document.querySelectorAll('.yard-map a[href*="openstreetmap.org"]'),
    ];

    for (const control of controls) {
      const cr = control.getBoundingClientRect();

      if (cr.width === 0 || cr.height === 0) continue;

      const overlaps = !(
        wr.right <= cr.left + 1 ||
        wr.left >= cr.right - 1 ||
        wr.bottom <= cr.top + 1 ||
        wr.top >= cr.bottom - 1
      );

      if (overlaps) {
        const label =
          control.getAttribute("aria-label") ??
          control.textContent?.trim().slice(0, 30) ??
          control.tagName;

        errors.push(`map touch warning overlaps map control "${label}"`);
      }
    }

    return errors;
  });
}

const CASES: readonly MarketingStateCase[] = [
  {
    id: "mkt-home-mobile-dark",
    label: "Home · Mobile 360px Dark",
    path: "/",
    theme: "dark",
    viewport: { width: 360, height: 800 },
  },
  {
    id: "mkt-home-map-touch-dark",
    label: "Home Map Touch Hint · 360px Dark",
    path: "/",
    theme: "dark",
    viewport: { width: 360, height: 800 },
    prepare: triggerMapTouchHint,
    check: assertMapTouchHintClear,
  },
  {
    id: "mkt-home-map-touch-light",
    label: "Home Map Touch Hint · 360px Light",
    path: "/",
    theme: "light",
    viewport: { width: 360, height: 800 },
    prepare: triggerMapTouchHint,
    check: assertMapTouchHintClear,
  },
  {
    id: "mkt-map-page-touch-dark",
    label: "/map Touch Hint · 360px Dark",
    path: "/map",
    theme: "dark",
    viewport: { width: 360, height: 800 },
    prepare: triggerMapTouchHint,
    check: assertMapTouchHintClear,
  },
  {
    id: "mkt-map-page-tiles",
    label: "/map Tiles · 390px Light",
    path: "/map",
    theme: "light",
    viewport: { width: 390, height: 844 },
    check: assertOneTileZoom,
  },
  {
    id: "mkt-home-map-on-demand",
    label: "Home Map On Demand · 390px Light",
    path: "/",
    theme: "light",
    viewport: { width: 390, height: 844 },
    check: async (page) => {
      const early = await tileZooms(page);
      const pins = await page.locator(".yard-map-pin").count();
      await showMap(page);

      return [
        ...(early.length > 0 ? ["home fetched map tiles before the map was near the screen"] : []),
        ...(pins > 0 ? ["home hydrated the map before it was near the screen"] : []),
        ...(await assertOneTileZoom(page)),
      ];
    },
  },
  {
    id: "mkt-home-map-early-filter",
    label: "Home Filter Typed Early · 1280px Light",
    path: "/",
    theme: "light",
    viewport: { width: 1280, height: 900 },
    check: async (page) => {
      const filter = page.locator("#yard-filter");
      await filter.evaluate((input: HTMLInputElement) => {
        input.focus({ preventScroll: true });
        input.value = "AK";
      });
      await showMap(page);

      const kept = await filter.inputValue();
      const count = await page.locator("#yard-directory [aria-live]").first().textContent();

      return kept === "AK" && count === "1 of 4 yards"
        ? []
        : [`text typed before the map hydrated became "${kept}" (${count})`];
    },
  },
  {
    id: "mkt-home-map-yard-link",
    label: "Home Yard Link · 390px Light",
    path: "/?yard=pyp:1211",
    theme: "light",
    viewport: { width: 390, height: 844 },
    check: async (page) => {
      const card = page.getByRole("button", { name: "Close yard details" });

      return (await card.isVisible()) ? [] : ["a link to a yard did not open its card"];
    },
  },
  {
    id: "mkt-home-map-yard-file",
    label: "Home Yard File Fails Once · 390px Light",
    path: "/",
    theme: "light",
    viewport: { width: 390, height: 844 },
    check: async (page) => {
      const props = await page
        .locator('astro-island[component-url*="YardMap"]')
        .getAttribute("props");

      const failed: string[] = [];
      await page.route(
        "**/_astro/yards.*.js",
        (route) => {
          failed.push(route.request().url());

          return route.fulfill({ status: 503 });
        },
        { times: 1 },
      );
      await page.locator(".yard-map").scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      const dots = await page.locator(".yard-map-dots").count();
      await showMap(page);

      return [
        ...(props?.includes("vehicleCount") && !props.includes("lat")
          ? []
          : ["the home page's HTML repeats the yard list"]),
        ...(failed.length > 0 ? [] : ["the home map did not ask for its yard file"]),
        ...(dots > 0 ? [] : ["a failed yard file removed the server's dots"]),
      ];
    },
  },
  {
    id: "mkt-home-static-hero",
    label: "Home Search And Carousel · 1280px Light",
    path: "/",
    theme: "light",
    viewport: { width: 1280, height: 700 },
    check: async (page) => {
      const errors: string[] = [];

      if ((await page.locator("astro-island:not([ssr])").count()) > 0)
        errors.push("home hydrated an island before its section was near the screen");
      await page.getByRole("button", { name: "Pause recent vehicles" }).click();
      const play = page.getByRole("button", { name: "Play recent vehicles" });

      if ((await play.getAttribute("aria-pressed")) !== "true")
        errors.push("the carousel's pause button did not switch to play");

      await page.route("**/_astro/*.js", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        await route.fallback();
      });
      await page.reload({ waitUntil: "commit" });
      await page.locator("#home-search").pressSequentially("  F-150 ");
      await page.waitForLoadState("load");
      await page.waitForTimeout(300);
      await page.locator("#home-search").press("Enter");
      await page.waitForURL("**/search*");
      const { pathname, search } = new URL(page.url());

      if (pathname + search !== "/search?q=F-150")
        errors.push(`text typed before the script loaded was submitted as ${pathname + search}`);

      return errors;
    },
  },
  {
    id: "mkt-map-page-trackpad-zoom",
    label: "/map Trackpad Zoom · 1280px Light",
    path: "/map",
    theme: "light",
    viewport: { width: 1280, height: 900 },
    check: assertWholePinch,
  },
  {
    id: "mkt-map-page-trackpad-zoom-one-yard",
    label: "/map Trackpad Zoom From One Yard · 1280px Light",
    path: "/map",
    theme: "light",
    viewport: { width: 1280, height: 900 },
    prepare: async (page) => {
      await showMap(page);
      await page.locator("#yard-filter").fill("Austin");
      await page.waitForTimeout(500);
    },
    check: assertWholePinch,
  },
  {
    id: "mkt-map-directory-mobile",
    label: "/map Directory Open · 360px Dark",
    path: "/map",
    theme: "dark",
    viewport: { width: 360, height: 800 },
    prepare: async (page) => {
      const btn = page.getByRole("button", { name: /Browse/i }).first();
      await btn.click();
      await page.waitForTimeout(250);
      await page.locator("#yard-directory").scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
    },
    check: async (page) => {
      const visible = await page.locator("#yard-directory input").isVisible();

      return visible ? [] : ["yard directory search input not visible after tapping Browse"];
    },
  },
  {
    id: "mkt-pricing-mobile-dark",
    label: "/pricing · Mobile 360px Dark",
    path: "/pricing",
    theme: "dark",
    viewport: { width: 360, height: 800 },
    check: async (page) =>
      page.evaluate(() => {
        const errors: string[] = [];

        for (const loc of ["bottom_start_free", "bottom_search"]) {
          const el = document.querySelector<HTMLElement>(`[data-pricing-location="${loc}"]`);

          if (!el) {
            errors.push(`missing /pricing CTA [data-pricing-location="${loc}"]`);
            continue;
          }

          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);

          if (rect.height < 36) {
            errors.push(
              `/pricing CTA "${loc}" lost button height (${Math.round(rect.height)}px < 36px)`,
            );
          }

          if (Number.parseFloat(style.paddingLeft) < 8) {
            errors.push(`/pricing CTA "${loc}" lost horizontal button padding`);
          }
        }

        const bodyText = document.body.innerText;

        for (const snippet of ["Save 29% annually", "Save 29%"]) {
          if (!bodyText.includes(snippet)) {
            errors.push(`/pricing missing annual savings badge "${snippet}"`);
          }
        }

        const jsonLd = document.querySelector('script[type="application/ld+json"]')?.textContent;

        if (!jsonLd?.includes("SoftwareApplication")) {
          errors.push("/pricing missing SoftwareApplication JSON-LD");
        }

        return errors;
      }),
  },
  {
    id: "mkt-pricing-desktop-dark",
    label: "/pricing · Desktop 1440px Dark",
    path: "/pricing",
    theme: "dark",
    viewport: { width: 1440, height: 900 },
    check: async (page) => {
      const checkAlignment = async (mode: string) =>
        page.evaluate((currentMode) => {
          const errors: string[] = [];
          const cards = [...document.querySelectorAll<HTMLElement>('[data-slot="card"]')];

          if (cards.length !== 2) {
            return [`/pricing (${currentMode}) expected 2 plan cards, found ${cards.length}`];
          }

          const ctaTops = cards.map((card) =>
            Math.round(
              card
                .querySelector<HTMLElement>('[data-pricing-location="pricing_plan"], button')
                ?.getBoundingClientRect().top ?? -1,
            ),
          );

          const sepTops = cards.map((card) =>
            Math.round(
              card.querySelector<HTMLElement>('[data-slot="separator"]')?.getBoundingClientRect()
                .top ?? -1,
            ),
          );

          const ctaSpread = Math.max(...ctaTops) - Math.min(...ctaTops);
          const sepSpread = Math.max(...sepTops) - Math.min(...sepTops);

          if (ctaTops.some((top) => top < 0) || ctaSpread > 2) {
            errors.push(
              `/pricing (${currentMode}) plan CTA buttons misaligned (${ctaTops.join(", ")}px)`,
            );
          }

          if (sepTops.some((top) => top < 0) || sepSpread > 2) {
            errors.push(
              `/pricing (${currentMode}) plan card separators misaligned (${sepTops.join(", ")}px)`,
            );
          }

          return errors;
        }, mode);

      const annualErrors = await checkAlignment("annual");
      await page.getByRole("tab", { name: "Monthly" }).click();
      await page.waitForTimeout(150);
      const monthlyErrors = await checkAlignment("monthly");
      await page.getByRole("tab", { name: "Annual" }).click();
      await page.waitForTimeout(150);

      return [...annualErrors, ...monthlyErrors];
    },
  },
  ...(["light", "dark"] as const).flatMap((theme) =>
    [
      { name: "mobile", width: 360, height: 800 },
      { name: "desktop", width: 1440, height: 900 },
    ].map(({ name, ...viewport }): MarketingStateCase => ({
      id: `mkt-pricing-signed-in-${name}-${theme}`,
      label: `/pricing signed in · ${name} ${viewport.width}px ${theme}`,
      path: "/pricing",
      theme,
      viewport,
      viewer: { kind: "account", billing: "active-full", region: "TX" },
      check: async (page) => {
        const buttons = await page
          .locator('[data-slot="card"] [data-pricing-tier]')
          .allInnerTexts();

        return buttons.toSorted().join() === "Included in full access,Manage subscription"
          ? []
          : [`signed-in plan buttons read "${buttons.join(", ")}"`];
      },
    })),
  ),
  {
    id: "mkt-contact-mobile-dark",
    label: "/contact · Mobile 360px Dark",
    path: "/contact",
    theme: "dark",
    viewport: { width: 360, height: 800 },
    check: async (page) =>
      page.evaluate(() => {
        const link = document.querySelector<HTMLAnchorElement>('main a[href="/search"]');

        return link ? [] : ["/contact missing part-seeker deflection link to /search"];
      }),
  },
  {
    id: "mkt-request-yard-mobile-dark",
    label: "/request-yard · Mobile 360px Dark",
    path: "/request-yard",
    theme: "dark",
    viewport: { width: 360, height: 800 },
  },
  {
    id: "mkt-pro-mobile-dark",
    label: "/pro · Mobile 360px Dark",
    path: "/pro",
    theme: "dark",
    viewport: { width: 360, height: 800 },
    prepare: async (page) => {
      await page.locator("form").first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
    },
    check: async (page) => {
      const formErrors = await page.evaluate(() => {
        const errors: string[] = [];
        const form = document.querySelector<HTMLElement>("main form");

        if (!form) return ["/pro missing Pro waitlist form"];

        const formRect = form.getBoundingClientRect();

        if (formRect.right > window.innerWidth + 1) {
          errors.push(
            `/pro form overflows viewport: right=${Math.round(formRect.right)} > ${window.innerWidth}`,
          );
        }

        for (const el of form.querySelectorAll<HTMLElement>(
          'input:not([type="hidden"]), button, [role="combobox"]',
        )) {
          const rect = el.getBoundingClientRect();

          if (rect.width < 1 || rect.height < 1) continue;

          if (rect.right > formRect.right + 1 || rect.right > window.innerWidth + 1) {
            errors.push(
              `/pro control overflows form (${el.id || el.tagName}): right=${Math.round(rect.right)} > formRight=${Math.round(formRect.right)}`,
            );
          }
        }

        return errors;
      });

      const featureTrigger = page.locator("#pro-feature");
      await featureTrigger.click();
      await page.waitForTimeout(200);

      const popupErrors = await page.evaluate(() => {
        const popup = document.querySelector<HTMLElement>('[data-slot="select-content"]');

        if (!popup) return ["/pro #pro-feature select popup did not open"];

        const rect = popup.getBoundingClientRect();
        const errors: string[] = [];

        if (rect.left < -1 || rect.right > window.innerWidth + 1) {
          errors.push(
            `/pro select popup overflows viewport: left=${Math.round(rect.left)} right=${Math.round(rect.right)} vw=${window.innerWidth}`,
          );
        }

        if (window.innerWidth > 360) {
          errors.push(`/pro select popup expanded layout viewport to ${window.innerWidth}px`);
        }

        return errors;
      });

      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);

      return [...formErrors, ...popupErrors];
    },
  },
];

function resolveStaticFile(pathname: string): string | null {
  const clean = pathname.replace(/\/+$/u, "");

  const candidates =
    clean === ""
      ? [join(MARKETING_DIST, "index.html")]
      : [join(MARKETING_DIST, clean.slice(1)), join(MARKETING_DIST, clean.slice(1), "index.html")];

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }

  return null;
}

interface CaptureResult {
  readonly id: string;
  readonly label: string;
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly png: Buffer;
}

async function runCase(browser: Browser, state: MarketingStateCase): Promise<CaptureResult> {
  const context = await browser.newContext({
    viewport: state.viewport,
    deviceScaleFactor: 2,
    isMobile: state.viewport.width <= 480,
    hasTouch: state.viewport.width <= 480,
    colorScheme: state.theme,
  });

  const page = await context.newPage();
  const errors: string[] = [];

  // React reports a hydration mismatch as an uncaught error.
  if (state.viewer) page.on("pageerror", (error) => errors.push(`page error: ${error.message}`));

  try {
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());

      if (url.origin !== ORIGIN) {
        if (url.pathname.endsWith(".png") || url.hostname.includes("openstreetmap")) {
          // Return a lightweight 1x1 transparent PNG for map tiles so Pigeon mounts cleanly offline.
          await route.fulfill({
            status: 200,
            contentType: "image/png",
            body: Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
              "base64",
            ),
          });

          return;
        }

        await route.abort();

        return;
      }

      if (url.pathname === "/api/dashboard/viewer") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ kind: "guest" }),
        });

        return;
      }

      if (
        url.pathname === "/api/visitor-location" ||
        url.pathname === "/api/map/location-preference"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ location: null }),
        });

        return;
      }

      const filePath = resolveStaticFile(url.pathname);

      if (!filePath) {
        await route.fulfill({ status: 404, body: "Not found" });

        return;
      }

      const mime = MIME_TYPES.get(extname(filePath)) ?? "application/octet-stream";
      const body = readFileSync(filePath);

      await route.fulfill({
        status: 200,
        contentType: mime,
        body:
          state.viewer && extname(filePath) === ".html"
            ? rewritePricingViewer(new HTMLRewriter(), state.viewer).transform(body.toString())
            : body,
      });
    });

    await page.addInitScript((theme: string) => {
      localStorage.setItem("theme", theme);
    }, state.theme);

    await page.goto(`${ORIGIN}${state.path}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(300);

    if (state.prepare) await state.prepare(page);

    const overflow = await page.evaluate(
      () =>
        Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) -
        window.innerWidth,
    );

    if (overflow > 1) {
      errors.push(`horizontal overflow ${overflow}px`);
    }

    if (state.check) {
      errors.push(...(await state.check(page)));
    }

    const png = await page.screenshot({ type: "png" });

    return {
      id: state.id,
      label: state.label,
      ok: errors.length === 0,
      errors,
      png,
    };
  } finally {
    await context.close();
  }
}

async function writeSpriteSheet(
  browser: Browser,
  results: readonly CaptureResult[],
  outDir: string,
): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const sheetPath = join(outDir, "marketing-mobile-sheet-01.png");

  const tilesHtml = results
    .map((item) => {
      const badgeBg = item.ok ? "#166534" : "#991b1b";
      const badgeText = item.ok ? "PASS" : "FAIL";
      const dataUrl = `data:image/png;base64,${item.png.toString("base64")}`;

      return `<div class="tile">
        <div class="bar">
          <span class="label">${item.label}</span>
          <span class="badge" style="background:${badgeBg}">${badgeText}</span>
        </div>
        <div class="frame"><img src="${dataUrl}" /></div>
      </div>`;
    })
    .join("");

  const html = `<!doctype html><html><head><style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, sans-serif; }
    body { background: #111; color: #f5f5f5; padding: 16px; }
    .grid { display: grid; grid-template-columns: repeat(4, 320px); gap: 16px; }
    .tile { background: #1c1c1c; border: 1px solid #333; border-radius: 10px; overflow: hidden; }
    .bar { display: flex; justify-content: space-between; align-items: center; padding: 8px 10px; font-size: 12px; gap: 8px; }
    .label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .badge { color: #fff; font-weight: 700; font-size: 10px; padding: 2px 6px; border-radius: 999px; flex-shrink: 0; }
    .frame { height: 520px; overflow: hidden; background: #000; display: flex; justify-content: center; }
    .frame img { width: 100%; height: 100%; object-fit: cover; object-position: top; }
  </style></head><body><div class="grid">${tilesHtml}</div></body></html>`;

  const page = await browser.newPage({ viewport: { width: 1360, height: 1200 } });

  try {
    await page.setContent(html, { waitUntil: "load" });
    await page.screenshot({ path: sheetPath, fullPage: true });
  } finally {
    await page.close();
  }

  return sheetPath;
}

const sheetsIdx = process.argv.indexOf("--sheets");
const sheetsDir = sheetsIdx !== -1 ? process.argv[sheetsIdx + 1] : undefined;

const cleanupFixture = await buildMarketingWithFixture();
const executablePath = findChromium();

const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : undefined),
  args: ["--no-sandbox"],
});

try {
  const results: CaptureResult[] = [];

  for (const state of CASES) {
    const result = await runCase(browser, state);
    results.push(result);

    const status = result.ok ? "PASS" : `FAIL (${result.errors.join("; ")})`;
    process.stdout.write(`[${status}] ${result.id} — ${result.label}\n`);
  }

  if (sheetsDir) {
    const sheet = await writeSpriteSheet(browser, results, sheetsDir);
    process.stdout.write(`Wrote marketing mobile sprite sheet: ${sheet}\n`);
  }

  const failed = results.filter((item) => !item.ok);
  process.stdout.write(
    `Marketing mobile UI matrix: ${results.length - failed.length}/${results.length} passed.\n`,
  );

  if (failed.length > 0) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  cleanupFixture();
}
