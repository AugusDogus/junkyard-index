import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import dashboard from "@junkyard-index/hosted-cloud-web/server";
import { chromium, type Browser, type Page } from "playwright-core";

const ORIGIN = "http://ui-matrix.test";
const ASSETS = new URL("../dist/client/", import.meta.url);

// Inline SVG data URLs with intentionally different aspect ratios (wide 16:9 vs tall 3:4)
// to prove card photo containers lock to uniform 2:1 regardless of intrinsic dimensions.
const WIDE_PHOTO =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><rect width="800" height="400" fill="#2c3e50"/></svg>',
  );

const TALL_PHOTO =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="#3a4a3a"/></svg>',
  );

const AVATAR_PHOTO =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="32" fill="#4a6a1d"/></svg>',
  );

const SAMPLE_CARDS = [
  {
    objectID: "v-wide",
    source: "pyp",
    vin: "1GKS2EEF8BR388272",
    year: 2011,
    make: "GMC",
    model: "Yukon",
    sourceModel: "YUKON",
    color: "White",
    trim: "Denali",
    transmission: null,
    engine: null,
    imageUrl: "https://photos.test/wide.jpg",
    stockNumber: "1287-72546",
    detailsUrl: "https://example.test/v-1",
    locationCode: "1287",
    locationName: "Pick Your Part - Victorville",
    locationCity: "Victorville",
    stateAbbr: "CA",
    section: null,
    row: "718",
    space: null,
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-16" },
    _geoloc: { lat: 34.5362, lng: -117.2912 },
  },
  {
    objectID: "v-tall",
    source: "wrenchapart",
    vin: "WDBNG70J55A454330",
    year: 2005,
    make: "Mercedes-Benz",
    model: "S-Class",
    sourceModel: "S-CLASS",
    color: "Black",
    trim: "S430",
    transmission: null,
    engine: null,
    imageUrl: "https://photos.test/tall.jpg",
    stockNumber: "BWAP081798",
    detailsUrl: "https://example.test/v-2",
    locationCode: "belton",
    locationName: "Wrench-A-Part - Belton",
    locationCity: "Belton",
    stateAbbr: "TX",
    section: null,
    row: "718",
    space: null,
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-16" },
    _geoloc: { lat: 31.056, lng: -97.464 },
  },
  {
    objectID: "v-none",
    source: "wrenchapart",
    vin: "KNAFU4A23A5809130",
    year: 2010,
    make: "Kia",
    model: "Forte",
    sourceModel: "FORTE",
    color: "Black",
    trim: "GLS",
    transmission: null,
    engine: null,
    imageUrl: null,
    stockNumber: "BWAP081796",
    detailsUrl: "https://example.test/v-3",
    locationCode: "belton",
    locationName: "Wrench-A-Part - Belton",
    locationCity: "Belton",
    stateAbbr: "TX",
    section: null,
    row: "718",
    space: null,
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-16" },
    _geoloc: { lat: 31.056, lng: -97.464 },
  },
];

interface SettingsFixture {
  readonly user: {
    readonly id: string;
    readonly name: string;
    readonly email: string;
    readonly image: string | null;
  };
  readonly billing: string;
  readonly discord: {
    readonly linked: boolean;
    readonly discordId: string | null;
    readonly appInstalled: boolean;
    readonly appInstallUrl: string | null;
  };
  readonly location: {
    readonly mode: "auto" | "zip";
    readonly zipCode: string | null;
    readonly lat: number | null;
    readonly lng: number | null;
  };
}

const SETTINGS_READY: SettingsFixture = {
  user: {
    id: "user-1",
    name: "augie",
    email: "the@aug.dog",
    image: AVATAR_PHOTO,
  },
  billing: "active-full",
  discord: {
    linked: true,
    discordId: "123456789012345678",
    appInstalled: true,
    appInstallUrl: "https://discord.com/oauth2/authorize?client_id=123",
  },
  location: {
    mode: "zip",
    zipCode: "32571",
    lat: 30.6,
    lng: -87.0,
  },
};

const SAVED_READY = {
  owner: "candidate",
  tier: "full",
  discordReady: true,
  searches: [
    {
      id: "s1",
      name: "pre-2000 volvo",
      query: "volvo",
      filters: { makes: ["Volvo"], minYear: 1963, maxYear: 2000 },
      emailAlertsEnabled: true,
      discordAlertsEnabled: false,
    },
  ],
};

const ADMIN_READY = {
  generatedAt: "2026-12-16T19:27:46.000Z",
  todayDay: "2026-12-16",
  inventory: {
    totalVehicles: 512345,
    totalYards: 620,
    sourcesTotal: 89,
    sourcesPublishedToday: 60,
    sourcesErroredToday: 19,
    sourcesRejectedToday: 0,
    sourcesPaused: 3,
  },
  sources: [
    {
      source: "allied",
      todayDay: "2026-12-16",
      todayPublished: false,
      todayRejected: false,
      todayAttempts: 6,
      lastError: "Timeout 30000ms exceeded",
      lastCompletedAt: 1797447000000,
      latestPublishedAt: 1797360000000,
      liveVehicles: 1420,
      liveYards: 1,
      runs14d: 14,
      published14d: 13,
      rejected14d: 0,
      ownerPaused: false,
      flagPaused: false,
    },
    {
      source: "pyp",
      todayDay: "2026-12-16",
      todayPublished: true,
      todayRejected: false,
      todayAttempts: 1,
      lastError: null,
      lastCompletedAt: 1797447000000,
      latestPublishedAt: 1797447000000,
      liveVehicles: 120000,
      liveYards: 52,
      runs14d: 14,
      published14d: 14,
      rejected14d: 0,
      ownerPaused: false,
      flagPaused: false,
    },
  ],
  alerts: {
    savedSearchesTotal: 21,
    emailEnabled: 9,
    discordEnabled: 6,
    quarantined: 0,
    deliveries7dEmail: 3,
    deliveries7dDiscord: 2,
    recentChecks: [
      {
        id: "chk-1",
        day: "2026-12-13",
        status: "complete",
        startedAt: "2026-12-13T15:31:23Z",
        completedAt: "2026-12-13T15:31:24Z",
      },
    ],
  },
  analytics: {
    usersTotal: 231,
    usersVerified: 210,
    discordLinked: 12,
    discordInstalled: 8,
    signups7d: 14,
    signups30d: 45,
    paidByTier: [
      { tier: "free", count: 228 },
      { tier: "full", count: 3 },
    ],
    recentDeliveries: [
      {
        deliveryId: "del-1",
        eventType: "subscription.updated",
        outcome: "applied",
        receivedAt: "2026-12-16T17:00:00Z",
      },
    ],
  },
};

function findChromiumExecutable(): string | undefined {
  const defaultPath = chromium.executablePath();

  if (defaultPath && existsSync(defaultPath)) return defaultPath;

  const cacheDir = join(homedir(), ".cache", "ms-playwright");

  if (!existsSync(cacheDir)) return undefined;

  for (const entry of readdirSync(cacheDir).sort().reverse()) {
    const shellBin = join(
      cacheDir,
      entry,
      "chrome-headless-shell-linux64",
      "chrome-headless-shell",
    );

    if (existsSync(shellBin)) return shellBin;

    const fullBin = join(cacheDir, entry, "chrome-linux", "chrome");

    if (existsSync(fullBin)) return fullBin;
  }

  return undefined;
}

interface StateCase {
  readonly name: string;
  readonly path: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly theme: "dark" | "light";
  readonly signedIn: boolean;
  readonly searchPayload?: {
    readonly viewer: "guest" | "full";
    readonly nbHits: number;
    readonly extraFullServiceCount: number;
    readonly hits: typeof SAMPLE_CARDS;
  };
  readonly settingsPayload?: typeof SETTINGS_READY;
  readonly billingOverview?: string;
  readonly expectText: string;
  readonly forbidText?: readonly string[];
  readonly checkSearchCards?: boolean;
  readonly checkThemeToggle?: boolean;
}

const DESKTOP = { width: 1280, height: 800 } as const;
const MOBILE = { width: 390, height: 844 } as const;

const CASES: readonly StateCase[] = [
  {
    name: "search-full-dark-desktop",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: {
      viewer: "full",
      nbHits: 3,
      extraFullServiceCount: 163624,
      hits: SAMPLE_CARDS,
    },
    expectText: "2011 GMC Yukon",
    forbidText: ["Searching inventory", "Loading search"],
    checkSearchCards: true,
    checkThemeToggle: true,
  },
  {
    name: "search-full-light-desktop",
    path: "/search",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    searchPayload: {
      viewer: "full",
      nbHits: 3,
      extraFullServiceCount: 163624,
      hits: SAMPLE_CARDS,
    },
    expectText: "2011 GMC Yukon",
    forbidText: ["Searching inventory"],
    checkSearchCards: true,
  },
  {
    name: "search-guest-mobile",
    path: "/search",
    viewport: MOBILE,
    theme: "dark",
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 3,
      extraFullServiceCount: 0,
      hits: SAMPLE_CARDS,
    },
    expectText: "2011 GMC Yukon",
    forbidText: ["Searching inventory"],
    checkSearchCards: true,
  },
  {
    name: "search-empty-desktop",
    path: "/search?q=nonexistent",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: {
      viewer: "full",
      nbHits: 0,
      extraFullServiceCount: 0,
      hits: [],
    },
    expectText: "No vehicles found",
    forbidText: ["Searching inventory"],
  },
  {
    name: "settings-searches-dark-desktop",
    path: "/settings/searches",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "pre-2000 volvo",
    forbidText: ["Loading saved searches"],
  },
  {
    name: "settings-searches-mobile",
    path: "/settings/searches",
    viewport: MOBILE,
    theme: "light",
    signedIn: true,
    expectText: "pre-2000 volvo",
    forbidText: ["Loading saved searches"],
  },
  {
    name: "settings-notifications-dark-desktop",
    path: "/settings/notifications",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "Manage saved search alerts",
    forbidText: ["Loading notification settings"],
  },
  {
    name: "settings-notifications-unlinked",
    path: "/settings/notifications",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    settingsPayload: {
      ...SETTINGS_READY,
      discord: { linked: false, discordId: null, appInstalled: false, appInstallUrl: null },
    },
    expectText: "Connect Discord account",
    forbidText: ["Loading notification settings"],
  },
  {
    name: "settings-billing-dark-desktop",
    path: "/settings/billing",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "Open billing portal",
    forbidText: ["Loading billing status"],
  },
  {
    name: "settings-billing-free",
    path: "/settings/billing",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    settingsPayload: { ...SETTINGS_READY, billing: "none" },
    expectText: "Compare plans",
    forbidText: ["Loading billing status"],
  },
  {
    name: "settings-account-dark-desktop",
    path: "/settings/account",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "the@aug.dog",
    forbidText: ["Loading account details"],
  },
  {
    name: "saved-search-edit-desktop",
    path: "/saved-searches/s1/edit",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "Edit saved search",
    forbidText: ["Loading saved searches"],
  },
  {
    name: "admin-overview-dark-desktop",
    path: "/admin",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "512,345",
    forbidText: ["Loading admin data"],
  },
  {
    name: "admin-sources-dark-desktop",
    path: "/admin/sources",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "allied",
    forbidText: ["Loading admin data"],
  },
  {
    name: "admin-alerts-dark-desktop",
    path: "/admin/alerts",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "Recent alert check sweeps",
    forbidText: ["Loading admin data"],
  },
  {
    name: "admin-analytics-light-desktop",
    path: "/admin/analytics",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    expectText: "subscription.updated",
    forbidText: ["Loading admin data"],
  },
  {
    name: "admin-overview-mobile",
    path: "/admin",
    viewport: MOBILE,
    theme: "dark",
    signedIn: true,
    expectText: "512,345",
    forbidText: ["Loading admin data"],
  },
  {
    name: "subscribe-desktop",
    path: "/subscribe?tier=full&interval=monthly",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    billingOverview: "none",
    expectText: "Subscribe to alerts",
  },
  {
    name: "auth-sign-in-desktop",
    path: "/auth/sign-in",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: false,
    expectText: "Sign in to Junkyard Index",
  },
];

async function runCase(browser: Browser, testCase: StateCase): Promise<readonly string[]> {
  const failures: string[] = [];

  const context = await browser.newContext({
    viewport: testCase.viewport,
    colorScheme: testCase.theme,
    serviceWorkers: "block",
  });

  const page: Page = await context.newPage();

  page.on("pageerror", (err) => failures.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") failures.push(`console.error: ${msg.text()}`);
  });

  await page.addInitScript((theme: string) => {
    localStorage.setItem("theme", theme);
  }, testCase.theme);

  const settingsData = testCase.settingsPayload ?? SETTINGS_READY;
  const searchData = testCase.searchPayload;

  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());

    if (url.hostname === "wsrv.nl") {
      const inner = url.searchParams.get("url") ?? "";
      const svg = inner.includes("tall") ? TALL_PHOTO : WIDE_PHOTO;
      const body = decodeURIComponent(svg.replace("data:image/svg+xml,", ""));

      return route.fulfill({ contentType: "image/svg+xml", body });
    }

    if (url.origin !== ORIGIN) return route.abort();

    if (
      url.pathname === "/favicon.svg" ||
      url.pathname === "/icon.png" ||
      url.pathname === "/apple-icon.png"
    ) {
      return route.fulfill({ status: 204, body: "" });
    }

    if (url.pathname.startsWith("/assets/")) {
      const file = Bun.file(new URL(url.pathname.slice(1), ASSETS));

      if (await file.exists()) {
        return route.fulfill({
          contentType: file.type,
          body: Buffer.from(await file.arrayBuffer()),
        });
      }
    }

    if (url.pathname === "/api/auth/ok") {
      return route.fulfill({ json: { ok: false } });
    }

    if (url.pathname === "/api/dashboard/viewer") {
      return route.fulfill({ json: { kind: testCase.signedIn ? "account" : "guest" } });
    }

    if (url.pathname === "/api/auth/get-session") {
      return route.fulfill({
        json: testCase.signedIn ? { user: settingsData.user } : null,
      });
    }

    if (url.pathname === "/api/dashboard/settings") {
      return route.fulfill({ json: settingsData });
    }

    if (url.pathname === "/api/dashboard/saved-searches") {
      return route.fulfill({ json: SAVED_READY });
    }

    if (url.pathname === "/api/dashboard/admin") {
      return route.fulfill({ json: ADMIN_READY });
    }

    if (url.pathname === "/api/dashboard/billing-overview") {
      return route.fulfill({ json: testCase.billingOverview ?? "active-full" });
    }

    if (url.pathname === "/api/dashboard/search-browse") {
      return route.fulfill({ json: { regions: [], makes: [] } });
    }

    if (url.pathname === "/api/dashboard/search") {
      return route.fulfill({
        json: searchData ?? { viewer: "full", nbHits: 0, extraFullServiceCount: 0, hits: [] },
      });
    }

    if (req.resourceType() === "document") {
      const ssrHeaders = new Headers({
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      });

      if (testCase.signedIn) {
        ssrHeaders.set("x-jyi-settings-state", encodeURIComponent(JSON.stringify(settingsData)));
        ssrHeaders.set("x-jyi-saved-searches", encodeURIComponent(JSON.stringify(SAVED_READY)));
        ssrHeaders.set("x-jyi-location", encodeURIComponent(JSON.stringify(settingsData.location)));
        ssrHeaders.set(
          "x-jyi-account-hint",
          encodeURIComponent(
            JSON.stringify({
              state: "account",
              account: {
                name: settingsData.user.name,
                email: settingsData.user.email,
                image: settingsData.user.image,
              },
            }),
          ),
        );
      } else {
        ssrHeaders.set(
          "x-jyi-account-hint",
          encodeURIComponent(JSON.stringify({ state: "guest" })),
        );
      }

      if (testCase.billingOverview) {
        ssrHeaders.set("x-jyi-billing-overview", testCase.billingOverview);
      }

      const response = await dashboard.fetch(new Request(url, { headers: ssrHeaders }), {
        context: {
          apiFetch: async (apiUrl) => {
            const p = String(apiUrl);

            if (p.startsWith("/api/dashboard/search-browse")) {
              return Response.json({ regions: [], makes: [] });
            }

            if (p.startsWith("/api/dashboard/search") && searchData) {
              return Response.json(searchData);
            }

            if (p.startsWith("/api/dashboard/admin")) {
              return Response.json(ADMIN_READY);
            }

            return new Response(null, { status: 404 });
          },
        },
      });

      const html = await response.text();

      for (const forbidden of testCase.forbidText ?? []) {
        if (html.includes(forbidden)) {
          failures.push(`SSR HTML contained forbidden loading text: "${forbidden}"`);
        }
      }

      return route.fulfill({ status: response.status, contentType: "text/html", body: html });
    }

    return route.abort();
  });

  try {
    await page.goto(ORIGIN + testCase.path, { waitUntil: "networkidle" });

    const bodyText = await page.locator("body").innerText();

    if (!bodyText.includes(testCase.expectText)) {
      failures.push(`Missing expected text "${testCase.expectText}"`);
    }

    for (const forbidden of testCase.forbidText ?? []) {
      if (bodyText.includes(forbidden)) {
        failures.push(`Rendered DOM contained forbidden loading text: "${forbidden}"`);
      }
    }

    const layoutViolations = await page.evaluate((checkSearchCards: boolean) => {
      const issues: string[] = [];

      // 1. Page-level horizontal overflow
      if (document.documentElement.scrollWidth > window.innerWidth + 1) {
        issues.push(
          `Horizontal page overflow: scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${window.innerWidth}`,
        );
      }

      // 2. Text / children overflowing bordered nav links, buttons, or cards
      const borderedControls = document.querySelectorAll<HTMLElement>(
        "nav a, main button, main a.border, section button",
      );

      for (const el of borderedControls) {
        const style = getComputedStyle(el);

        if (style.display === "none" || style.visibility === "hidden") continue;

        const rect = el.getBoundingClientRect();

        if (rect.width === 0 || rect.height === 0) continue;

        // Check if text overflows the box horizontally (e.g. whitespace-nowrap inside narrow sidebar)
        if (el.scrollWidth > el.clientWidth + 2) {
          issues.push(
            `Control overflow: "${el.innerText.replace(/\s+/g, " ").trim().slice(0, 60)}" scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`,
          );
        }

        // Check every inline/block child stays within its parent's right edge
        for (const child of el.children) {
          const childRect = child.getBoundingClientRect();

          if (childRect.width > 0 && childRect.right > rect.right + 2) {
            const label =
              child instanceof HTMLElement ? child.innerText.trim().slice(0, 60) : child.tagName;

            issues.push(
              `Child pokes past border: "${label}" childRight=${Math.round(childRect.right)} > parentRight=${Math.round(rect.right)}`,
            );
          }
        }
      }

      // 3. No broken images
      for (const img of document.querySelectorAll<HTMLImageElement>("img")) {
        const rect = img.getBoundingClientRect();

        if (rect.width > 0 && (!img.complete || img.naturalWidth === 0)) {
          issues.push(`Broken image: alt="${img.alt}" src="${img.src.slice(0, 80)}"`);
        }
      }

      // 4. Search-specific card geometry & spacing invariants
      if (checkSearchCards) {
        const photos = [...document.querySelectorAll<HTMLElement>(".guest-photo")];

        if (photos.length >= 2) {
          const heights = photos.map((p) => Math.round(p.getBoundingClientRect().height));
          const spread = Math.max(...heights) - Math.min(...heights);

          if (spread > 2) {
            issues.push(`Uneven .guest-photo heights across cards: ${heights.join(", ")}px`);
          }

          for (const photo of photos) {
            const r = photo.getBoundingClientRect();
            const ratio = r.width / r.height;

            if (Math.abs(ratio - 2) > 0.1) {
              issues.push(
                `.guest-photo aspect ratio drifted from 2:1: got ${ratio.toFixed(2)} (${Math.round(r.width)}x${Math.round(r.height)})`,
              );
            }
          }
        }

        const extra = document.querySelector<HTMLElement>(".guest-results-extra");
        const cards = document.querySelector<HTMLElement>(".guest-cards");

        if (extra && cards) {
          const gap = cards.getBoundingClientRect().top - extra.getBoundingClientRect().bottom;

          if (gap < 10) {
            issues.push(`"Show them" bar too close to cards: gap=${Math.round(gap)}px (< 10px)`);
          }
        }
      }

      return issues;
    }, Boolean(testCase.checkSearchCards));

    failures.push(...layoutViolations);

    // 5. Interactive atomic Light/Dark theme switch check
    if (testCase.checkThemeToggle) {
      await page.getByRole("button", { name: "Account menu" }).click();
      await page.getByRole("button", { name: "light", exact: true }).click();

      const lightCheck = await page.evaluate(() => {
        const bodyStyle = getComputedStyle(document.body);
        const menuItem = document.querySelector<HTMLElement>('[role="menuitem"]');
        const itemStyle = menuItem ? getComputedStyle(menuItem) : null;

        return {
          hasDarkClass: document.documentElement.classList.contains("dark"),
          bodyBg: bodyStyle.backgroundColor,
          bodyColor: bodyStyle.color,
          itemColor: itemStyle?.color ?? null,
        };
      });

      if (lightCheck.hasDarkClass) {
        failures.push("Light theme toggle left .dark class on <html>");
      }

      if (
        lightCheck.bodyBg === lightCheck.bodyColor ||
        lightCheck.bodyBg === lightCheck.itemColor
      ) {
        failures.push(
          `Theme contrast glitch after switching to Light: bg=${lightCheck.bodyBg} color=${lightCheck.bodyColor} item=${lightCheck.itemColor}`,
        );
      }
    }
  } finally {
    await context.close();
  }

  return failures;
}

const started = performance.now();
const executablePath = findChromiumExecutable();

const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : undefined),
});

try {
  // Run states in small parallel batches for speed
  const results: { readonly name: string; readonly failures: readonly string[] }[] = [];
  const batchSize = 4;

  for (let i = 0; i < CASES.length; i += batchSize) {
    const batch = CASES.slice(i, i + batchSize);

    const batchResults = await Promise.all(
      batch.map(async (entry) => ({
        name: entry.name,
        failures: await runCase(browser, entry),
      })),
    );

    results.push(...batchResults);
  }

  const elapsed = ((performance.now() - started) / 1000).toFixed(2);
  const failed = results.filter((r) => r.failures.length > 0);

  for (const r of results) {
    const icon = r.failures.length === 0 ? "✓" : "✗";
    console.log(`${icon} ${r.name}`);

    for (const f of r.failures) console.log(`    - ${f}`);
  }

  console.log(
    `\nUI state matrix: ${results.length - failed.length}/${results.length} states passed in ${elapsed}s`,
  );

  if (failed.length > 0) process.exit(1);
} finally {
  await browser.close();
}
