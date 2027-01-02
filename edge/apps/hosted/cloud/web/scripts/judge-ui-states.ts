import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import dashboard from "@junkyard-index/hosted-cloud-web/server";
import { chromium, type Browser, type Page } from "playwright-core";

const ORIGIN = "http://ui-matrix.test";
const ASSETS = new URL("../dist/client/", import.meta.url);

// Inline SVG data URLs with intentionally different aspect ratios (wide 2:1 vs tall 2:3)
// to prove card photo containers lock to uniform 2:1 regardless of intrinsic dimensions.
const WIDE_PHOTO =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><rect width="800" height="400" fill="#2c3e50"/><text x="400" y="210" font-size="36" fill="#cbd5e1" text-anchor="middle" font-family="monospace">WIDE 2:1</text></svg>',
  );

const TALL_PHOTO =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="#3a4a3a"/><text x="200" y="310" font-size="32" fill="#d6edaf" text-anchor="middle" font-family="monospace">TALL 2:3</text></svg>',
  );

const AVATAR_PHOTO =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="32" fill="#4a6a1d"/><text x="32" y="40" font-size="24" fill="#f2f3ed" text-anchor="middle" font-family="monospace">A</text></svg>',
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
    engine: "6.2L V8",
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
    transmission: "Automatic",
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
    source: "bigd",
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
    stockNumber: "BIGD-81796",
    detailsUrl: "https://bigdsalvage.com/inventory/",
    locationCode: "dallas",
    locationName: "Big D Pick & Pull",
    locationCity: "Dallas",
    stateAbbr: "TX",
    section: null,
    row: "14",
    space: null,
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-16" },
    _geoloc: { lat: 32.7767, lng: -96.797 },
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

const NEARBY_BOUNTIES = [
  {
    id: "b-nearby-1",
    partName: "Oil pump plate and gears",
    yearMin: 2006,
    yearMax: 2006,
    make: "Subaru",
    model: "B9 Tribeca",
    pullerPayoutCents: 8500,
    shippingCents: 3500,
    distanceMiles: 14,
  },
  {
    id: "b-nearby-2",
    partName: "Wheel / Rim",
    yearMin: 2000,
    yearMax: 2005,
    make: "Ford",
    model: "Mustang",
    pullerPayoutCents: 8500,
    shippingCents: 3500,
    distanceMiles: 29,
  },
];

const SAVED_READY = {
  owner: "candidate" as const,
  tier: "full" as const,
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

const SAVED_EMPTY = {
  owner: "candidate" as const,
  tier: "full" as const,
  discordReady: true,
  searches: [],
};

const SAVED_FREE_EMPTY = {
  owner: "candidate" as const,
  tier: "free" as const,
  discordReady: false,
  searches: [],
};

const SAVED_FREE_AT_LIMIT = {
  owner: "candidate" as const,
  tier: "free" as const,
  discordReady: false,
  searches: SAVED_READY.searches.slice(0, 1),
};

const ADMIN_READY = {
  generatedAt: "2026-12-16T19:27:46.000Z",
  todayDay: "2026-12-16",
  inventory: {
    totalVehicles: 512345,
    totalYards: 620,
    sourcesTotal: 89,
    sourcesPublishedToday: 60,
    sourcesResumingToday: 1,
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
      todayResuming: false,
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
      source: "hollanderstores",
      todayDay: "2026-12-16",
      todayPublished: false,
      todayRejected: false,
      todayResuming: true,
      todayAttempts: 3,
      lastError: "Pass soft deadline reached; checkpoint saved and will resume next tick.",
      lastCompletedAt: 1797447000000,
      latestPublishedAt: 1797360000000,
      liveVehicles: 184000,
      liveYards: 14,
      runs14d: 14,
      published14d: 14,
      rejected14d: 0,
      ownerPaused: false,
      flagPaused: false,
    },
    {
      source: "pyp",
      todayDay: "2026-12-16",
      todayPublished: true,
      todayRejected: false,
      todayResuming: false,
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
      { provider: "stripe", tier: "full", count: 4 },
      { provider: "stripe", tier: "full (trial)", count: 2 },
      { provider: "polar", tier: "full", count: 3 },
      { provider: "polar", tier: "free", count: 222 },
    ],
    recentDeliveries: [
      {
        provider: "stripe",
        deliveryId: "stripe:cus_123:abc",
        eventType: "subscription.active (full)",
        outcome: "synced",
        receivedAt: "2026-12-16T18:00:00Z",
      },
      {
        provider: "polar",
        deliveryId: "del-1",
        eventType: "subscription.updated",
        outcome: "applied",
        receivedAt: "2026-12-16T17:00:00Z",
      },
    ],
    bounties: {
      openCount: 2,
      openGrossCents: 27000,
      inProgressCount: 1,
      fundedEscrowCount: 1,
      fundedEscrowCents: 13500,
      completedCount: 1,
      completedGrossCents: 13500,
      completedPlatformFeeCents: 1500,
      pendingOffersCount: 3,
      pullersTotal: 4,
      pullersPayoutReady: 2,
    },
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
  readonly searchStatus?: number;
  readonly searchPayload?: {
    readonly viewer: "guest" | "free" | "full";
    readonly nbHits: number;
    readonly extraFullServiceCount: number;
    readonly hits: typeof SAMPLE_CARDS;
  };
  readonly savedPayload?:
    | typeof SAVED_READY
    | typeof SAVED_EMPTY
    | typeof SAVED_FREE_EMPTY
    | typeof SAVED_FREE_AT_LIMIT;
  readonly settingsPayload?: SettingsFixture;
  readonly adminForbidden?: boolean;
  readonly billingOverview?: string;
  readonly trialEligible?: boolean;
  readonly expectText: string;
  readonly forbidText?: readonly string[];
  readonly checkSearchCards?: boolean;
  readonly checkThemeToggle?: boolean;
  readonly checkStickyToolbar?: boolean;
  readonly checkDestructiveContrast?: boolean;
  readonly interact?: (page: Page) => Promise<void>;
}

const DESKTOP = { width: 1280, height: 800 } as const;
const MOBILE = { width: 390, height: 844 } as const;

const FULL_SEARCH = {
  viewer: "full" as const,
  nbHits: 3,
  extraFullServiceCount: 163624,
  hits: SAMPLE_CARDS,
};

const STICKY_SCROLL_Y = 600;

async function waitForRouterHydrated(page: Page) {
  await page.waitForFunction(
    () => document.documentElement.dataset["jyiRouterRendered"] === "true",
    undefined,
    { timeout: 10_000 },
  );
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
}

async function scrollResults(page: Page) {
  await waitForRouterHydrated(page);
  await page.evaluate(async (y) => {
    window.scrollTo(0, y);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }, STICKY_SCROLL_Y);
}

// Scrolled results must never show through between the sticky site header and the search toolbar.
async function stickyToolbarViolations(page: Page): Promise<readonly string[]> {
  const startY = await page.evaluate(() => window.scrollY);
  await scrollResults(page);

  const geometry = await page.evaluate(() => {
    const header = document.querySelector("body > header");
    const toolbar = document.querySelector<HTMLElement>(".guest-toolbar");

    if (!header || !toolbar) return null;

    return {
      scrollY: window.scrollY,
      headerBottom: header.getBoundingClientRect().bottom,
      toolbarTop: toolbar.getBoundingClientRect().top,
      toolbarBackground: getComputedStyle(toolbar).backgroundColor,
    };
  });

  if (startY === 0) await page.evaluate(() => window.scrollTo(0, 0));

  if (!geometry) return ["Sticky check: missing body > header or .guest-toolbar"];

  const issues: string[] = [];

  if (geometry.scrollY < STICKY_SCROLL_Y / 2) {
    issues.push(
      `Sticky check: page could not scroll to ${STICKY_SCROLL_Y}px (scrollY=${geometry.scrollY})`,
    );
  }

  if (geometry.toolbarTop > geometry.headerBottom + 1) {
    issues.push(
      `Sticky header/toolbar bleed gap: toolbar.top=${geometry.toolbarTop.toFixed(1)} > header.bottom=${geometry.headerBottom.toFixed(1)} + 1 at scrollY=${geometry.scrollY}`,
    );
  }

  if (/rgba\(.*,\s*0\)$|transparent/u.test(geometry.toolbarBackground)) {
    issues.push(`Sticky toolbar background is transparent: ${geometry.toolbarBackground}`);
  }

  return issues;
}

// Let the popover's entrance animation finish before the screenshot.
async function settlePopover(page: Page) {
  await page.waitForTimeout(250);
}

// An open facet popover must float over the results, never over a filter control.
async function expectPopoverBelowFilters(page: Page) {
  const overlap = await page.evaluate(() => {
    const popover = document.querySelector(".guest-filters .filter-popover");
    const panel = document.querySelector("section.guest-filters");

    if (!popover || !panel) return "facet popover or filters panel is missing";
    const box = popover.getBoundingClientRect();

    const hit = [...panel.querySelectorAll("button, select, input, a")].find((control) => {
      if (popover.contains(control)) return false;
      const rect = control.getBoundingClientRect();

      return (
        rect.width > 0 &&
        rect.left < box.right &&
        rect.right > box.left &&
        rect.top < box.bottom &&
        rect.bottom > box.top
      );
    });

    return hit ? `facet popover covers ${hit.outerHTML.slice(0, 120)}` : null;
  });

  if (overlap) throw new Error(overlap);
}

const CASES: readonly StateCase[] = [
  {
    name: "search-full-dark-desktop",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "2011 GMC Yukon",
    forbidText: ["Searching inventory", "Loading search"],
    checkSearchCards: true,
    checkThemeToggle: true,
    checkStickyToolbar: true,
  },
  {
    name: "search-full-light-desktop",
    path: "/search",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "2011 GMC Yukon",
    forbidText: ["Searching inventory"],
    checkSearchCards: true,
    checkStickyToolbar: true,
  },
  {
    name: "search-card-info-popover-dark",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Search the inventory table by VIN",
    forbidText: ["Searching inventory"],
    checkSearchCards: true,
    interact: async (page) => {
      const infoBtn = page.getByRole("button", { name: "How to find this vehicle" });
      await infoBtn.click();
      await page.getByRole("tooltip").waitFor({ state: "visible" });
      await page.waitForTimeout(160);
    },
  },
  {
    name: "search-account-menu-open",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Sign out",
    forbidText: ["Searching inventory"],
    interact: async (page) => {
      await page.getByRole("button", { name: "Account menu" }).click();
    },
  },
  {
    name: "search-sort-open-dark",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Distance (Nearest)",
    forbidText: ["Searching inventory"],
    interact: async (page) => {
      await page.getByRole("combobox", { name: /^Sort vehicles:/u }).click();
      await page.getByRole("option", { name: "Distance (Nearest)" }).waitFor({ state: "visible" });
      await page.waitForTimeout(150);
    },
  },
  {
    name: "search-advanced-guest-dark",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 3,
      extraFullServiceCount: 163_624,
      hits: SAMPLE_CARDS,
    },
    expectText: "Unlock Advanced search & all filters",
    forbidText: [
      "Searching inventory",
      "$0 due today",
      "Compare plans",
      "Create account to continue",
    ],
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: "Advanced search, upgrade required" }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.waitFor({ state: "visible" });
      await dialog
        .getByRole("button", { name: "Start 7\u2011day free trial" })
        .waitFor({ state: "visible" });
    },
  },
  {
    name: "search-upgrade-modal-guest-desktop",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 3,
      extraFullServiceCount: 0,
      hits: SAMPLE_CARDS,
    },
    expectText: "Unlock all filters",
    forbidText: ["Searching inventory", "Create Free Account", "$0 due today"],
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: "Unlock Salvage yard filter" }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.waitFor({ state: "visible" });

      if (new URL(page.url()).pathname !== "/search") {
        throw new Error("Clicking locked filter navigated away from /search");
      }

      const assertDesktopTabsSingleLine = async (label: string) => {
        const tabError = await page.evaluate((tierLabel) => {
          const tabs = [
            ...document.querySelectorAll<HTMLElement>('[data-slot="dialog-content"] [role="tab"]'),
          ];

          if (tabs.length < 2) return `${tierLabel}: missing billing interval tabs`;

          for (const tab of tabs) {
            if (tab.scrollWidth > tab.clientWidth + 1) {
              return `${tierLabel}: desktop tab "${tab.textContent?.trim()}" overflows horizontally`;
            }

            const box = tab.getBoundingClientRect();

            if (box.height > 36) {
              return `${tierLabel}: desktop tab "${tab.textContent?.trim()}" wrapped (height=${box.height.toFixed(1)}px)`;
            }
          }

          const first = tabs[0]?.getBoundingClientRect();
          const second = tabs[1]?.getBoundingClientRect();

          if (first && second && Math.abs(first.height - second.height) > 1) {
            return `${tierLabel}: desktop tabs have unequal height (${first.height.toFixed(1)} vs ${second.height.toFixed(1)})`;
          }

          return null;
        }, label);

        if (tabError) throw new Error(tabError);
      };

      await assertDesktopTabsSingleLine("Full");
      await dialog.getByRole("tab", { name: /Monthly/u }).click();
      await assertDesktopTabsSingleLine("Full-Monthly");
      await dialog.getByRole("tab", { name: /Annual/u }).click();
      await assertDesktopTabsSingleLine("Full-Annual");

      // Submitting the email form without checking terms shows inline consent alert & focuses checkbox
      // instead of being blocked by native validation on a visually hidden checkbox input.
      if ((await dialog.locator("#upgrade-name").count()) !== 0) {
        throw new Error("UpgradeModal should not render a Name input");
      }

      await dialog.locator("#upgrade-email").fill("alex@example.com");
      await dialog.locator("#upgrade-password").fill("TestPassword123!");
      await dialog.getByRole("button", { name: "Start 7\u2011day free trial" }).click();

      const alertText = await dialog.locator('[role="alert"]').textContent();

      if (!alertText?.includes("Confirm the Terms")) {
        throw new Error(`Expected inline consent alert on form submit, got: ${alertText}`);
      }

      const focusedCheckbox = await page.evaluate(
        () => document.activeElement?.getAttribute("data-slot") === "checkbox",
      );

      if (!focusedCheckbox) {
        throw new Error("Expected consent validation to focus the shadcn checkbox");
      }
    },
  },
  {
    name: "search-upgrade-modal-guest-mobile-360",
    path: "/search",
    viewport: { width: 360, height: 800 },
    theme: "light",
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 3,
      extraFullServiceCount: 0,
      hits: SAMPLE_CARDS,
    },
    expectText: "Unlock all filters",
    forbidText: ["Searching inventory", "Create Free Account", "$0 due today"],
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: "Unlock Make filter" }).click();

      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.waitFor({ state: "visible" });
      await settlePopover(page);

      const assertTabsFit = async (label: string) => {
        const tabError = await page.evaluate((tierLabel) => {
          const list = document.querySelector('[data-slot="dialog-content"] [role="tablist"]');

          const tabs = [
            ...document.querySelectorAll<HTMLElement>('[data-slot="dialog-content"] [role="tab"]'),
          ];

          if (!list || tabs.length < 2) return `${tierLabel}: missing billing interval tabs`;

          const listBox = list.getBoundingClientRect();

          for (const tab of tabs) {
            if (tab.scrollWidth > tab.clientWidth + 1) {
              return `${tierLabel}: tab "${tab.textContent?.trim()}" overflows horizontally (${tab.scrollWidth} > ${tab.clientWidth})`;
            }

            const box = tab.getBoundingClientRect();

            if (box.left < listBox.left - 1 || box.right > listBox.right + 1) {
              return `${tierLabel}: tab "${tab.textContent?.trim()}" escapes tablist bounds`;
            }

            for (const child of tab.children) {
              const childBox = child.getBoundingClientRect();

              if (childBox.left < box.left - 1 || childBox.right > box.right + 1) {
                return `${tierLabel}: child "${child.textContent?.trim()}" overflows tab "${tab.textContent?.trim()}"`;
              }
            }
          }

          const first = tabs[0]?.getBoundingClientRect();
          const second = tabs[1]?.getBoundingClientRect();

          if (first && second && first.right > second.left + 1) {
            return `${tierLabel}: billing interval tabs overlap (${first.right} > ${second.left})`;
          }

          if (first && second && Math.abs(first.height - second.height) > 1) {
            return `${tierLabel}: billing interval tabs have unequal height (${first.height.toFixed(1)} vs ${second.height.toFixed(1)})`;
          }

          if (first && second && Math.abs(first.top - second.top) > 1) {
            return `${tierLabel}: billing interval tabs are not top-aligned (${first.top.toFixed(1)} vs ${second.top.toFixed(1)})`;
          }

          return null;
        }, label);

        if (tabError) throw new Error(tabError);
      };

      await assertTabsFit("Full");
      await dialog.getByRole("tab", { name: /Monthly/u }).click();
      await assertTabsFit("Full-Monthly");
      await dialog.getByRole("tab", { name: /Annual/u }).click();
      await assertTabsFit("Full-Annual");

      const fitError = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-slot="dialog-content"]');

        if (!el) return "missing dialog";

        if (el.scrollHeight > el.clientHeight + 1) {
          return `UpgradeModal scrolled vertically at 360x800 (${el.scrollHeight} > ${el.clientHeight})`;
        }

        const items = [...el.querySelectorAll<HTMLElement>("ul li")];

        for (const item of items) {
          if (item.getBoundingClientRect().height > 26) {
            return `Benefit wrapped to multiple lines at 360px: "${item.textContent?.trim()}" (${item.getBoundingClientRect().height.toFixed(1)}px)`;
          }
        }

        return null;
      });

      if (fitError) throw new Error(fitError);
    },
  },
  {
    name: "search-upgrade-modal-free-mobile",
    path: "/search",
    viewport: MOBILE,
    theme: "dark",
    signedIn: true,
    billingOverview: "stripe-checkout",
    trialEligible: true,
    savedPayload: SAVED_FREE_EMPTY,
    searchPayload: {
      viewer: "free",
      nbHits: 3,
      extraFullServiceCount: 0,
      hits: SAMPLE_CARDS,
    },
    expectText: "Unlock all filters",
    forbidText: ["Searching inventory", "Create Free Account"],
    interact: async (page) => {
      const checkoutBodies: string[] = [];

      await page.route("**/api/dashboard/billing-checkout", async (route) => {
        checkoutBodies.push(route.request().postData() ?? "");
        await route.fulfill({ status: 200, json: {} });
      });

      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: "Unlock Make filter" }).click();

      const openFilterSheets = await page.locator("dialog.guest-filters[open]").count();

      if (openFilterSheets > 0) {
        throw new Error("Mobile filter sheet remained open behind UpgradeModal");
      }

      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.waitFor({ state: "visible" });
      await dialog.getByText("$0 due today").waitFor({ state: "visible" });

      // Submitting before checking terms surfaces inline alert instead of native hidden-input tooltip
      await dialog.getByRole("button", { name: "Start 7\u2011day free trial" }).click();
      const consentAlert = await dialog.locator('[role="alert"]').textContent();

      if (!consentAlert?.includes("Confirm the Terms")) {
        throw new Error(
          `Expected inline consent alert before accepting terms, got: ${consentAlert}`,
        );
      }

      if (checkoutBodies.length !== 0) {
        throw new Error("Unchecked terms should not fire billing-checkout");
      }

      await dialog.locator('[data-slot="checkbox"]').click();
      await dialog.getByRole("button", { name: "Start 7\u2011day free trial" }).click();
      await dialog.locator('[role="alert"]').waitFor({ state: "visible" });

      const checkoutBody = checkoutBodies[0] ?? "";

      if (
        !checkoutBody.includes('"tier":"full"') ||
        !checkoutBody.includes('"provider":"stripe"')
      ) {
        throw new Error(`Expected direct Stripe billing-checkout POST, got ${checkoutBody}`);
      }

      if (new URL(page.url()).pathname !== "/search") {
        throw new Error("Signed-in checkout flow navigated away from /search before Stripe URL");
      }
    },
  },
  {
    name: "search-filters-open-dark",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Advanced search",
    forbidText: ["Searching inventory"],
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
    },
  },
  {
    name: "search-filters-guest-open-dark",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 3,
      extraFullServiceCount: 163_624,
      hits: SAMPLE_CARDS,
    },
    expectText: "Unlock filters",
    forbidText: ["Searching inventory"],
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
    },
  },
  {
    name: "search-filters-state-open-dark",
    path: "/search?makes%5B%5D=Honda",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Search states",
    forbidText: ["Searching inventory"],
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: "State", exact: true }).click();
      await page.getByRole("checkbox", { name: "TX" }).check();
      await settlePopover(page);
      await expectPopoverBelowFilters(page);
    },
  },
  {
    name: "search-filters-sources-open-light",
    path: "/search?arrivalWindow%5B%5D=7d&minYear=1998&maxYear=2005",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "All sources",
    forbidText: ["Searching inventory"],
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: "Inventory sources", exact: true }).click();
      await settlePopover(page);
    },
  },
  {
    name: "search-filters-mobile-sheet",
    path: "/search",
    viewport: MOBILE,
    theme: "dark",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Show results",
    forbidText: ["Searching inventory"],
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: "Add filter", exact: true }).click();
      await page.getByRole("button", { name: "State", exact: true }).click();
      await page.getByRole("checkbox", { name: "CA" }).check();
      await settlePopover(page);
    },
  },
  {
    name: "search-advanced-open-dark",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Advanced search",
    forbidText: ["Searching inventory"],
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: "Advanced search" }).click();
    },
  },
  {
    name: "search-save-dialog-dark",
    path: "/search?q=civic&saveSearch=1",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Search name",
    forbidText: ["Searching inventory"],
  },
  {
    name: "search-guest-capped-desktop",
    path: "/search",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 500,
      extraFullServiceCount: 0,
      hits: Array.from({ length: 8 }, (_, round) =>
        SAMPLE_CARDS.map((card, idx) => ({ ...card, objectID: `v-${round}-${idx}` })),
      ).flat(),
    },
    expectText: "476 more vehicles not shown",
    forbidText: ["Searching inventory", "Create Free Account"],
    checkSearchCards: true,
    interact: async (page) => {
      await page.locator(".guest-upgrade").scrollIntoViewIfNeeded();
      await page.locator(".guest-upgrade button.guest-btn-primary").waitFor();
    },
  },
  {
    name: "search-free-capped-desktop",
    path: "/search",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    billingOverview: "none",
    savedPayload: SAVED_FREE_EMPTY,
    searchPayload: {
      viewer: "free",
      nbHits: 500,
      extraFullServiceCount: 0,
      hits: Array.from({ length: 8 }, (_, round) =>
        SAMPLE_CARDS.map((card, idx) => ({ ...card, objectID: `v-${round}-${idx}` })),
      ).flat(),
    },
    expectText: "Unlock all results",
    forbidText: ["Searching inventory", "Create Free Account"],
    checkSearchCards: true,
    interact: async (page) => {
      await page.locator(".guest-upgrade").scrollIntoViewIfNeeded();
      await page.locator(".guest-upgrade button.guest-btn-primary").waitFor();
    },
  },
  {
    name: "search-free-save-locked-dark",
    path: "/search?q=civic&saveSearch=1",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    billingOverview: "stripe-checkout",
    trialEligible: true,
    savedPayload: SAVED_FREE_AT_LIMIT,
    searchPayload: {
      viewer: "free",
      nbHits: 3,
      extraFullServiceCount: 0,
      hits: SAMPLE_CARDS,
    },
    expectText: "Save unlimited searches & get alerts",
    forbidText: ["Searching inventory", "Compare plans"],
    interact: async (page) => {
      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.waitFor({ state: "visible" });
      await dialog.getByRole("link", { name: "Manage your saved search" }).waitFor();
      await dialog.getByRole("button", { name: "Start 7\u2011day free trial" }).waitFor();
    },
  },
  {
    name: "search-free-first-save-prompt-mobile",
    path: "/search?q=civic",
    viewport: MOBILE,
    theme: "dark",
    signedIn: true,
    billingOverview: "stripe-checkout",
    trialEligible: true,
    savedPayload: SAVED_FREE_EMPTY,
    searchPayload: {
      viewer: "free",
      nbHits: 500,
      extraFullServiceCount: 0,
      hits: Array.from({ length: 8 }, (_, round) =>
        SAMPLE_CARDS.map((card, idx) => ({ ...card, objectID: `v-free-prompt-${round}-${idx}` })),
      ).flat(),
    },
    expectText: "Save this search for free",
    forbidText: ["Searching inventory", "Create Free Account"],
    checkSearchCards: true,
    interact: async (page) => {
      const prompt = page.getByRole("complementary", { name: "Save your first search" });
      await prompt.waitFor({ state: "visible" });
      await prompt.getByRole("link", { name: "Save this search" }).waitFor({ state: "visible" });
    },
  },
  {
    name: "search-free-post-save-alerts-desktop",
    path: "/search?q=civic",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    billingOverview: "stripe-checkout",
    trialEligible: true,
    savedPayload: SAVED_FREE_EMPTY,
    searchPayload: {
      viewer: "free",
      nbHits: 500,
      extraFullServiceCount: 0,
      hits: Array.from({ length: 8 }, (_, round) =>
        SAMPLE_CARDS.map((card, idx) => ({ ...card, objectID: `v-free-saved-${round}-${idx}` })),
      ).flat(),
    },
    expectText: 'Saved "civic"',
    forbidText: ["Searching inventory", "Create Free Account"],
    checkSearchCards: true,
    interact: async (page) => {
      let created = false;
      const checkoutBodies: string[] = [];

      await page.route("**/api/dashboard/saved-searches", async (route) => {
        if (route.request().method() === "POST") {
          created = true;
          await route.fulfill({ status: 200, json: { id: "s-created-1" } });

          return;
        }

        await route.fulfill({
          status: 200,
          json: created
            ? {
                owner: "candidate",
                tier: "free",
                discordReady: false,
                searches: [
                  {
                    id: "s-created-1",
                    name: "civic",
                    query: "civic",
                    filters: {},
                    emailAlertsEnabled: false,
                    discordAlertsEnabled: false,
                  },
                ],
              }
            : SAVED_FREE_EMPTY,
        });
      });

      await page.route("**/api/dashboard/billing-checkout", async (route) => {
        checkoutBodies.push(route.request().postData() ?? "");
        await route.fulfill({ status: 200, json: {} });
      });

      const prompt = page.getByRole("complementary", { name: "Save your first search" });
      await prompt.waitFor({ state: "visible" });
      await prompt.getByRole("link", { name: "Save this search" }).click();

      const saveDialog = page.locator("dialog.saved-dialog[open]");
      await saveDialog.waitFor({ state: "visible" });
      await saveDialog.getByRole("button", { name: "Save search" }).click();

      const confirmation = page.getByRole("status", { name: "Saved search confirmation" });
      await confirmation.waitFor({ state: "visible" });
      await confirmation.getByRole("button", { name: "Turn on arrival alerts" }).click();

      const upgradeDialog = page.locator('[data-slot="dialog-content"]');
      await upgradeDialog.waitFor({ state: "visible" });
      await upgradeDialog.getByRole("button", { name: "Start 7\u2011day free trial" }).waitFor();
      await upgradeDialog.locator('[data-slot="checkbox"]').click();
      await upgradeDialog.getByRole("button", { name: "Start 7\u2011day free trial" }).click();
      await page.waitForTimeout(150);

      const parsedBody = checkoutBodies[0] ? JSON.parse(checkoutBodies[0]) : null;

      if (parsedBody?.returnTo !== "/saved-searches/s-created-1/edit?focus=alerts") {
        throw new Error(
          `Expected post-save checkout returnTo=/saved-searches/s-created-1/edit?focus=alerts, got ${JSON.stringify(parsedBody)}`,
        );
      }

      await upgradeDialog.getByRole("button", { name: "Close" }).click();
      await upgradeDialog.waitFor({ state: "hidden" });
      await confirmation.waitFor({ state: "visible" });
    },
  },
  {
    name: "search-guest-save-outcome-mobile-dark",
    path: "/search?q=civic",
    viewport: MOBILE,
    theme: "dark",
    signedIn: false,
    billingOverview: "stripe-checkout",
    trialEligible: true,
    savedPayload: SAVED_FREE_EMPTY,
    searchPayload: {
      viewer: "guest",
      nbHits: 3,
      extraFullServiceCount: 0,
      hits: SAMPLE_CARDS,
    },
    expectText: 'Saved "civic"',
    forbidText: ["Searching inventory"],
    checkSearchCards: true,
    interact: async (page) => {
      let signedUp = false;
      const checkoutBodies: string[] = [];

      // http://ui-matrix.test is not a secure context (no crypto.randomUUID), and client-side
      // router.invalidate() checks navigator.userAgent for HeadlessChrome in SearchAccess.
      await page.evaluate(() => {
        Object.defineProperty(navigator, "userAgent", {
          configurable: true,
          value:
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        });

        if (!("randomUUID" in crypto)) {
          let seq = 0;
          Object.defineProperty(crypto, "randomUUID", {
            configurable: true,
            value: () => {
              seq += 1;

              return `550e8400-e29b-41d4-a716-${String(seq).padStart(12, "0")}`;
            },
          });
        }
      });

      await page.route("**/api/auth/sign-up/email", async (route) => {
        signedUp = true;
        await route.fulfill({
          status: 200,
          json: {
            token: "tok-guest-save",
            user: { id: "u-guest-save", email: "buyer@example.com", name: "Buyer" },
          },
        });
      });

      await page.route("**/api/dashboard/search*", async (route) => {
        if (new URL(route.request().url()).pathname !== "/api/dashboard/search") {
          await route.fallback();

          return;
        }

        await route.fulfill({
          status: 200,
          json: {
            viewer: signedUp ? "free" : "guest",
            nbHits: 3,
            extraFullServiceCount: 0,
            hits: SAMPLE_CARDS,
          },
        });
      });

      await page.route("**/api/dashboard/saved-searches", async (route) => {
        if (route.request().method() === "POST") {
          await route.fulfill({
            status: 200,
            json: { outcome: "saved", id: "s-guest-1", name: "civic", tier: "free" },
          });

          return;
        }

        await route.fulfill({
          status: 200,
          json: {
            owner: "candidate",
            tier: "free",
            discordReady: false,
            searches: [
              {
                id: "s-guest-1",
                name: "civic",
                query: "civic",
                filters: {},
                emailAlertsEnabled: false,
                discordAlertsEnabled: false,
              },
            ],
          },
        });
      });

      await page.route("**/api/dashboard/billing-checkout", async (route) => {
        checkoutBodies.push(route.request().postData() ?? "");
        await route.fulfill({ status: 200, json: {} });
      });

      await page.getByRole("button", { name: "Save search" }).click();
      const authDialog = page.locator('[data-slot="dialog-content"]');
      await authDialog.waitFor({ state: "visible" });
      await authDialog.locator('input[name="name"]').fill("Buyer");
      await authDialog.locator('input[type="email"]').fill("buyer@example.com");
      await authDialog.locator('input[type="password"]').fill("Hunter2!StrongPass");
      await authDialog.locator('[data-slot="checkbox"]').click();
      await authDialog.getByRole("button", { name: /create account/i }).click();

      const notice = page.getByRole("status", { name: "Saved search result" });
      await notice.waitFor({ state: "visible" });
      await notice.getByRole("link", { name: "Rename" }).waitFor({ state: "visible" });

      if ((await page.getByRole("button", { name: "Get arrival alerts" }).count()) !== 0) {
        throw new Error(
          "Expected thin-results Get arrival alerts button to be suppressed while SaveOutcomeNotice is visible",
        );
      }

      await notice.getByRole("button", { name: "Turn on arrival alerts" }).click();

      const upgradeDialog = page.locator('[data-slot="dialog-content"]');
      await upgradeDialog.waitFor({ state: "visible" });
      await upgradeDialog.getByRole("button", { name: "Start 7\u2011day free trial" }).waitFor();
      await upgradeDialog.locator('[data-slot="checkbox"]').click();
      await upgradeDialog.getByRole("button", { name: "Start 7\u2011day free trial" }).click();
      await page.waitForTimeout(150);

      const parsedBody = checkoutBodies[0] ? JSON.parse(checkoutBodies[0]) : null;

      if (parsedBody?.returnTo !== "/saved-searches/s-guest-1/edit?focus=alerts") {
        throw new Error(
          `Expected guest-save checkout returnTo=/saved-searches/s-guest-1/edit?focus=alerts, got ${JSON.stringify(parsedBody)}`,
        );
      }

      await upgradeDialog.getByRole("button", { name: "Close" }).click();
      await upgradeDialog.waitFor({ state: "hidden" });
      await notice.waitFor({ state: "visible" });
    },
  },
  {
    name: "search-guest-locked-state-desktop-dark",
    path: "/search?states%5B%5D=Texas&yardTypes%5B%5D=all",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 3,
      extraFullServiceCount: 0,
      hits: SAMPLE_CARDS,
    },
    expectText: "All-dates filtering by Texas requires a paid plan",
    forbidText: ["Searching inventory"],
    checkSearchCards: true,
    interact: async (page) => {
      await page.locator(".guest-locked-notice").waitFor();
      await page.locator(".guest-locked-notice button", { hasText: "Show last 7 days" }).waitFor();
      await page
        .locator(".guest-locked-notice a.guest-btn-primary[href^='/auth/sign-up?returnTo=']")
        .waitFor();
    },
  },
  {
    name: "search-guest-locked-source-mobile-light",
    path: "/search?sources%5B%5D=pyp&yardTypes%5B%5D=all",
    viewport: MOBILE,
    theme: "light",
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 3,
      extraFullServiceCount: 0,
      hits: SAMPLE_CARDS,
    },
    expectText: "All-dates filtering by LKQ Pick Your Part requires a paid plan",
    forbidText: ["Searching inventory"],
    checkSearchCards: true,
    interact: async (page) => {
      await page.locator(".guest-locked-notice").waitFor();
      await page.locator(".guest-locked-notice button", { hasText: "Show last 7 days" }).waitFor();
    },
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
    checkStickyToolbar: true,
  },
  {
    name: "search-scrolled-sticky-desktop",
    path: "/search",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "2011 GMC Yukon",
    forbidText: ["Searching inventory"],
    checkStickyToolbar: true,
    interact: scrollResults,
  },
  {
    name: "search-scrolled-sticky-mobile",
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
    checkStickyToolbar: true,
    interact: scrollResults,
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
    expectText: "Notify me when a nonexistent arrives",
    forbidText: ["Searching inventory"],
    interact: async (page) => {
      await page.evaluate(() => {
        document.documentElement.dataset.jyiSpaMarker = "alive";
      });
      await page.getByRole("link", { name: "Save search for alerts" }).click();
      const saveDialog = page.locator("dialog.saved-dialog[open]");
      await saveDialog.waitFor({ state: "visible" });
      const marker = await page.evaluate(() => document.documentElement.dataset.jyiSpaMarker);

      if (marker !== "alive") {
        throw new Error(
          "Clicking Save search for alerts on zero results triggered a full document reload",
        );
      }

      await saveDialog.getByRole("button", { name: "Cancel" }).click();
      await saveDialog.waitFor({ state: "hidden" });
    },
  },
  {
    name: "search-error-desktop",
    path: "/search?q=broken",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    searchStatus: 503,
    expectText: "Search is temporarily unavailable",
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
    name: "settings-searches-empty-light",
    path: "/settings/searches",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    savedPayload: SAVED_EMPTY,
    expectText: "Save & turn on alerts",
    forbidText: ["Loading saved searches"],
  },
  {
    name: "settings-searches-checkout-return-desktop",
    path: "/settings/searches?checkout=success",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    savedPayload: SAVED_EMPTY,
    expectText: "2006 Honda Civic",
    forbidText: ["Loading saved searches", "Create first search", "unreadable response"],
    interact: async (page) => {
      const createdBodies: string[] = [];

      await page.route("**/api/dashboard/saved-searches", async (route) => {
        if (route.request().method() === "POST") {
          createdBodies.push(route.request().postData() ?? "");
          // Simulate an unconfirmed response (truncated JSON) after the server already committed the save.
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: "{truncated",
          });

          return;
        }

        if (createdBodies.length > 0) {
          // Hold the follow-up GET briefly so we can verify the submit button stays locked.
          await new Promise((resolve) => setTimeout(resolve, 300));
        }

        await route.fulfill({
          status: 200,
          json:
            createdBodies.length > 0
              ? {
                  owner: "candidate",
                  tier: "full",
                  discordReady: true,
                  searches: [
                    {
                      id: "s-inline-1",
                      name: "2006 Honda Civic",
                      query: "2006 Honda Civic",
                      filters: {},
                      emailAlertsEnabled: true,
                      discordAlertsEnabled: true,
                    },
                  ],
                }
              : SAVED_EMPTY,
        });
      });

      const input = page.getByLabel("Vehicle, make, model, or VIN");
      const submit = page.getByRole("button", { name: "Save & turn on alerts" });
      await input.waitFor({ state: "visible" });
      await input.fill("2006 Honda Civic");
      await submit.click();
      await page.getByText("Checking your saved searches now.").waitFor({ state: "visible" });

      if (!(await submit.isDisabled())) {
        throw new Error(
          "Expected submit button to remain disabled while verifying an unconfirmed save",
        );
      }

      await page.getByRole("link", { name: "Open saved search 2006 Honda Civic" }).waitFor();

      const parsedBody = createdBodies[0] ? JSON.parse(createdBodies[0]) : null;

      if (
        createdBodies.length !== 1 ||
        parsedBody?.action !== "create" ||
        parsedBody?.query !== "2006 Honda Civic" ||
        parsedBody?.emailAlertsEnabled !== true ||
        parsedBody?.discordAlertsEnabled !== true
      ) {
        throw new Error(
          `Expected 1 inline saved-search create payload with alerts enabled, got ${JSON.stringify(createdBodies)}`,
        );
      }
    },
  },
  {
    name: "settings-searches-checkout-return-mobile",
    path: "/settings/searches?checkout=success",
    viewport: MOBILE,
    theme: "light",
    signedIn: true,
    savedPayload: SAVED_EMPTY,
    expectText: "Set up your first arrival alert",
    forbidText: ["Loading saved searches", "Create first search"],
  },
  {
    name: "settings-searches-free-light",
    path: "/settings/searches",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    billingOverview: "none",
    savedPayload: SAVED_FREE_EMPTY,
    settingsPayload: { ...SETTINGS_READY, billing: "none" },
    expectText: "Save search",
    forbidText: ["Loading saved searches"],
    interact: async (page) => {
      await page.getByLabel("Vehicle, make, model, or VIN").waitFor({ state: "visible" });
      await page.locator('.saved-empty-card button[type="submit"]').waitFor({ state: "visible" });
      await page
        .locator(
          ".saved-empty-card a.saved-btn-secondary[href='/subscribe?tier=full&interval=annual']",
        )
        .waitFor();
      await page
        .locator(".saved-empty-card a.saved-btn-secondary[href='/search?focus=search']")
        .waitFor();
    },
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
    name: "settings-notifications-verified",
    path: "/settings/notifications",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "Manage saved search alerts",
    forbidText: ["Loading notification settings"],
  },
  {
    name: "settings-notifications-install",
    path: "/settings/notifications",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    settingsPayload: {
      ...SETTINGS_READY,
      discord: {
        linked: true,
        discordId: "123456789012345678",
        appInstalled: false,
        appInstallUrl: "https://discord.com/oauth2/authorize?client_id=123",
      },
    },
    expectText: "Install Discord app",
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
    name: "settings-billing-full-dark",
    path: "/settings/billing",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    expectText: "Open billing portal",
    forbidText: ["Loading billing status"],
  },
  {
    name: "settings-billing-free-light",
    path: "/settings/billing",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    settingsPayload: { ...SETTINGS_READY, billing: "none" },
    expectText: "Compare plans",
    forbidText: ["Loading billing status"],
  },
  {
    name: "settings-billing-attention-dark",
    path: "/settings/billing",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    settingsPayload: { ...SETTINGS_READY, billing: "needs_attention" },
    expectText: "Needs attention",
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
    name: "admin-forbidden-desktop",
    path: "/admin",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: false,
    adminForbidden: true,
    expectText: "Page not found",
    forbidText: ["512,345", "Loading admin data", "Alerts & search", "Refresh"],
  },

  {
    name: "subscribe-free-dark",
    path: "/subscribe?tier=full&interval=monthly",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    billingOverview: "none",
    expectText: "Get full access",
  },
  {
    name: "subscribe-stripe-trial-dark",
    path: "/subscribe?tier=full&interval=annual",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    billingOverview: "stripe-checkout",
    trialEligible: true,
    expectText: "Start 7\u2011day free trial",
    interact: async (page) => {
      await page.locator("nav[aria-label='Billing interval'] a[aria-current='page']").waitFor();
    },
  },
  {
    name: "subscribe-stripe-returning-dark",
    path: "/subscribe?tier=full&interval=annual",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: true,
    billingOverview: "stripe-checkout",
    trialEligible: false,
    expectText: "Continue to checkout",
    forbidText: [
      "$0 due today",
      "Start 7\u2011day free trial",
      "7\u2011day free trial",
      "Start 7-day free trial",
      "7-day free trial",
    ],
  },
  {
    name: "subscribe-lite-mobile-light",
    path: "/subscribe?tier=lite&interval=annual",
    viewport: MOBILE,
    theme: "light",
    signedIn: true,
    billingOverview: "stripe-checkout",
    expectText: "The Lite plan is no longer available for new sign-ups.",
  },
  {
    name: "subscribe-active-light",
    path: "/subscribe?tier=full&interval=monthly",
    viewport: DESKTOP,
    theme: "light",
    signedIn: true,
    billingOverview: "active-full",
    expectText: "Get full access",
  },
  {
    name: "auth-sign-in-dark",
    path: "/auth/sign-in",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: false,
    expectText: "Sign in to Junkyard Index",
  },
  {
    name: "auth-sign-up-light",
    path: "/auth/sign-up",
    viewport: DESKTOP,
    theme: "light",
    signedIn: false,
    expectText: "Create your Junkyard Index account",
  },
  {
    name: "auth-forgot-password-dark",
    path: "/auth/forgot-password",
    viewport: DESKTOP,
    theme: "dark",
    signedIn: false,
    expectText: "Forgot password",
  },
];

interface CaseOutcome {
  readonly name: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly theme: "dark" | "light";
  readonly failures: readonly string[];
  readonly screenshotBase64?: string;
}

async function runCase(
  browser: Browser,
  testCase: StateCase,
  captureScreenshot: boolean,
): Promise<CaseOutcome> {
  const failures: string[] = [];

  const context = await browser.newContext({
    viewport: testCase.viewport,
    colorScheme: testCase.theme,
    serviceWorkers: "block",
  });

  const page: Page = await context.newPage();

  page.on("pageerror", (err) => failures.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      if (testCase.searchStatus === 503 && msg.text().includes("503")) return;

      if (testCase.adminForbidden && msg.text().includes("404")) return;

      failures.push(`console.error: ${msg.text()}`);
    }
  });

  await page.addInitScript((theme: string) => {
    localStorage.setItem("theme", theme);
    let copiedText = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedText = text;
        },
        readText: async () => copiedText,
      },
    });
  }, testCase.theme);

  const settingsData = testCase.settingsPayload ?? SETTINGS_READY;
  const savedData = testCase.savedPayload ?? SAVED_READY;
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

    // The footer's live status chip reads the public status page.
    if (url.origin === "https://status.junkyardindex.com" && url.pathname === "/index.json") {
      return route.fulfill({
        json: {
          included: [
            { type: "status_page_section", id: "1", attributes: { position: 0 } },
            {
              type: "status_page_resource",
              attributes: { status_page_section_id: 1, status: "operational" },
            },
          ],
        },
        headers: { "access-control-allow-origin": "*" },
      });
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
      return route.fulfill({ json: { ok: true } });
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
      if (url.searchParams.get("view") === "nearby-bounties")
        return route.fulfill({ json: savedData === SAVED_READY ? NEARBY_BOUNTIES : [] });

      return route.fulfill({ json: savedData });
    }

    if (url.pathname === "/api/dashboard/admin") {
      if (testCase.adminForbidden) return route.fulfill({ status: 404, body: "" });

      return route.fulfill({ json: ADMIN_READY });
    }

    if (url.pathname === "/api/dashboard/billing-overview") {
      const headers: Record<string, string> = {};

      if (testCase.trialEligible !== undefined) {
        headers["x-jyi-trial-eligible"] = testCase.trialEligible ? "true" : "false";
      }

      return route.fulfill({ json: testCase.billingOverview ?? "active-full", headers });
    }

    if (url.pathname === "/api/bounties/nearby") {
      return route.fulfill({ json: { count: 0, maxBountyCents: 0, topBounty: null } });
    }

    if (url.pathname === "/api/dashboard/search-browse") {
      return route.fulfill({ json: { regions: [], makes: [] } });
    }

    if (url.pathname === "/api/dashboard/search-filters") {
      return route.fulfill({
        json: {
          makes: ["Honda", "Ford", "GMC", "Volvo"],
          colors: ["Black", "White", "Silver"],
          states: ["CA", "TX"],
          yards: ["Pick Your Part - Victorville", "Wrench-A-Part - Belton"],
          sources: ["pyp", "wrenchapart"],
          drivetrains: ["AWD", "4WD", "FWD", "RWD"],
          transmissions: ["Manual", "Automatic"],
          engines: ["Turbo", "V6", "V8+", "Diesel"],
          trims: ["EX", "XLT", "GTI"],
        },
      });
    }

    if (url.pathname === "/api/dashboard/search") {
      if (testCase.searchStatus && testCase.searchStatus !== 200) {
        return route.fulfill({ status: testCase.searchStatus, body: "unavailable" });
      }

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
        ssrHeaders.set("x-jyi-saved-searches", encodeURIComponent(JSON.stringify(savedData)));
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

      if (testCase.trialEligible !== undefined) {
        ssrHeaders.set("x-jyi-trial-eligible", testCase.trialEligible ? "true" : "false");
      }

      const response = await dashboard.fetch(new Request(url, { headers: ssrHeaders }), {
        context: {
          apiFetch: async (apiUrl) => {
            const p = String(apiUrl);

            if (p.startsWith("/api/dashboard/search-browse")) {
              return Response.json({ regions: [], makes: [] });
            }

            if (p.startsWith("/api/dashboard/search") && searchData && !testCase.searchStatus) {
              return Response.json(searchData);
            }

            if (p.startsWith("/api/dashboard/admin") && !testCase.adminForbidden) {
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

  let screenshotBase64: string | undefined;

  try {
    await page.goto(ORIGIN + testCase.path, { waitUntil: "networkidle" });
    await waitForRouterHydrated(page);

    if (testCase.interact) await testCase.interact(page);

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

      if (document.documentElement.scrollWidth > window.innerWidth + 1) {
        issues.push(
          `Horizontal page overflow: scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${window.innerWidth}`,
        );
      }

      const borderedControls = document.querySelectorAll<HTMLElement>(
        "nav a, main button, main a.border, section button",
      );

      for (const el of borderedControls) {
        const style = getComputedStyle(el);

        if (style.display === "none" || style.visibility === "hidden") continue;

        const rect = el.getBoundingClientRect();

        if (rect.width === 0 || rect.height === 0) continue;

        if (el.scrollWidth > el.clientWidth + 2) {
          issues.push(
            `Control overflow: "${el.innerText.replace(/\s+/g, " ").trim().slice(0, 60)}" scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`,
          );
        }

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

      // Anchored filter popovers must stay fully inside the viewport.
      for (const popover of document.querySelectorAll<HTMLElement>(".filter-popover")) {
        const rect = popover.getBoundingClientRect();

        if (rect.left < 0 || rect.right > document.documentElement.clientWidth) {
          issues.push(
            `Filter popover clipped by viewport: left=${Math.round(rect.left)} right=${Math.round(rect.right)}`,
          );
        }
      }

      for (const img of document.querySelectorAll<HTMLImageElement>("img")) {
        const rect = img.getBoundingClientRect();
        const inViewport = rect.bottom > 0 && rect.top < window.innerHeight;

        if (img.loading === "lazy" && !inViewport) continue;

        if (rect.width > 0 && (!img.complete || img.naturalWidth === 0)) {
          issues.push(`Broken image: alt="${img.alt}" src="${img.src.slice(0, 80)}"`);
        }
      }

      for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) {
        if (dialog.classList.contains("guest-filters")) continue;
        const rect = dialog.getBoundingClientRect();

        if (window.innerWidth >= 768 && rect.width < window.innerWidth * 0.8 && rect.left < 16) {
          issues.push(
            `Open modal dialog pinned to left edge: left=${Math.round(rect.left)}px (missing margin: auto)`,
          );
        }
      }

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

        const cardEls = [...document.querySelectorAll<HTMLElement>(".guest-card")];

        for (const card of cardEls) {
          if (card.querySelector(".guest-card-actions details")) {
            issues.push("Search card still renders <details> inside .guest-card-actions");
          }

          if (card.querySelector(".guest-photo-stock")) {
            issues.push("Search card still renders .guest-photo-stock pill on photo");
          }

          const vinCell = card.querySelector<HTMLElement>(".guest-vin");

          const vinBtn = vinCell?.querySelector<HTMLButtonElement>(
            'button.guest-vin-copy[aria-label^="Copy VIN"]',
          );

          if (vinCell && !vinBtn) {
            issues.push(`Missing click-to-copy VIN button inside .guest-vin`);
          }
        }

        if (window.innerWidth >= 1024 && cardEls.length >= 3) {
          const rowActionTops = cardEls
            .slice(0, 3)
            .map((card) =>
              Math.round(
                card.querySelector(".guest-card-actions")?.getBoundingClientRect().top ?? 0,
              ),
            );

          const actionSpread = Math.max(...rowActionTops) - Math.min(...rowActionTops);

          if (actionSpread > 2) {
            issues.push(
              `Uneven .guest-card-actions alignment across desktop row: ${rowActionTops.join(", ")}px`,
            );
          }
        }

        for (const popover of document.querySelectorAll<HTMLElement>(
          ".guest-destination-popover",
        )) {
          const popRect = popover.getBoundingClientRect();
          const ownerCard = popover.closest<HTMLElement>(".guest-card");

          if (ownerCard) {
            const cardRect = ownerCard.getBoundingClientRect();

            if (popRect.left < cardRect.left - 1 || popRect.right > cardRect.right + 1) {
              issues.push(
                `Destination info popover overflows its card horizontally: pop=[${Math.round(popRect.left)}, ${Math.round(popRect.right)}] card=[${Math.round(cardRect.left)}, ${Math.round(cardRect.right)}]`,
              );
            }
          }
        }
      }

      return issues;
    }, Boolean(testCase.checkSearchCards));

    failures.push(...layoutViolations);

    if (testCase.checkStickyToolbar) failures.push(...(await stickyToolbarViolations(page)));

    if (captureScreenshot) {
      const buf = await page.screenshot({ type: "png", fullPage: false });
      screenshotBase64 = buf.toString("base64");
    }

    if (testCase.path.startsWith("/search")) {
      failures.push(...(await auditSearchButtonContrast(page, testCase.theme)));
    }

    if (testCase.checkDestructiveContrast) {
      failures.push(...(await auditDestructiveContrast(page, testCase.theme)));
    }

    if (testCase.checkSearchCards) {
      const firstVinBtn = page.locator('.guest-vin button[aria-label^="Copy VIN"]').first();

      if ((await firstVinBtn.count()) > 0) {
        const expectedVin = (await firstVinBtn.innerText()).trim();

        const beforeHeight = await firstVinBtn.evaluate(
          (el) => el.closest(".guest-vin")?.getBoundingClientRect().height ?? 0,
        );

        await firstVinBtn.click();
        await firstVinBtn.locator("svg").waitFor({ state: "visible" });

        const copyCheck = await firstVinBtn.evaluate(async (el) => ({
          copiedAttr: el.getAttribute("data-copied"),
          text: el.textContent?.trim() ?? "",
          statusText:
            el.closest(".guest-vin")?.querySelector('[role="status"]')?.textContent?.trim() ?? "",
          afterHeight: el.closest(".guest-vin")?.getBoundingClientRect().height ?? 0,
          clipboard: await navigator.clipboard.readText(),
        }));

        if (copyCheck.copiedAttr !== "true" || !copyCheck.text.includes("Copied")) {
          failures.push(
            `Clicking VIN button did not show Copied state: data-copied=${copyCheck.copiedAttr} text="${copyCheck.text}"`,
          );
        }

        if (copyCheck.clipboard !== expectedVin) {
          failures.push(
            `Clicking VIN button copied "${copyCheck.clipboard}" instead of "${expectedVin}"`,
          );
        }

        if (copyCheck.statusText !== "VIN copied") {
          failures.push(
            `Clicking VIN button left status text "${copyCheck.statusText}" instead of "VIN copied"`,
          );
        }

        if (Math.abs(copyCheck.afterHeight - beforeHeight) > 1) {
          failures.push(
            `Clicking VIN button shifted row height: before=${beforeHeight.toFixed(1)} after=${copyCheck.afterHeight.toFixed(1)}`,
          );
        }
      }
    }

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

  return {
    name: testCase.name,
    viewport: testCase.viewport,
    theme: testCase.theme,
    failures,
    ...(screenshotBase64 ? { screenshotBase64 } : undefined),
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function writeSpriteSheets(
  browser: Browser,
  outcomes: readonly CaseOutcome[],
  outDir: string,
): Promise<readonly string[]> {
  mkdirSync(outDir, { recursive: true });
  const perSheet = 8;
  const cols = 2;
  const tileW = 640;
  const written: string[] = [];

  const context = await browser.newContext({
    viewport: { width: cols * tileW + 64, height: 1800 },
    deviceScaleFactor: 1,
  });

  const page = await context.newPage();

  try {
    for (let s = 0; s < outcomes.length; s += perSheet) {
      const slice = outcomes.slice(s, s + perSheet);
      const sheetIndex = Math.floor(s / perSheet) + 1;

      const cardsHtml = slice
        .map((item, idx) => {
          const num = String(s + idx + 1).padStart(2, "0");
          const ok = item.failures.length === 0;
          const statusColor = ok ? "#4ade80" : "#f87171";
          const statusLabel = ok ? "PASS" : `FAIL (${item.failures.length})`;

          return `
            <div style="background:#161a14;border:1px solid ${ok ? "#2c3229" : "#ef4444"};display:flex;flex-direction:column;">
              <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;border-bottom:1px solid #2c3229;font:600 13px/1.3 ui-monospace,monospace;color:#e6e9de;">
                <span>#${num} ${escapeHtml(item.name)} (${item.viewport.width}×${item.viewport.height} · ${item.theme})</span>
                <span style="color:${statusColor};">${statusLabel}</span>
              </div>
              <div style="padding:8px;display:flex;justify-content:center;align-items:flex-start;background:#0b0d0a;">
                ${
                  item.screenshotBase64
                    ? `<img src="data:image/png;base64,${item.screenshotBase64}" style="max-width:100%;max-height:400px;width:auto;height:auto;border:1px solid #2c3229;display:block;" />`
                    : `<div style="color:#969d90;padding:40px;font:12px monospace;">No screenshot</div>`
                }
              </div>
            </div>
          `;
        })
        .join("");

      const html = `<!DOCTYPE html><html><body style="margin:0;padding:20px;background:#0a0c09;color:#e6e9de;">
        <div style="font:600 15px ui-monospace,monospace;margin-bottom:14px;color:#d6edaf;">
          Junkyard Index UI State Matrix — Sheet ${sheetIndex} (${s + 1}–${s + slice.length} of ${outcomes.length})
        </div>
        <div style="display:grid;grid-template-columns:repeat(${cols}, ${tileW}px);gap:16px;align-items:start;">
          ${cardsHtml}
        </div>
      </body></html>`;

      await page.setContent(html, { waitUntil: "load" });
      const filePath = resolve(outDir, `ui-sheet-${String(sheetIndex).padStart(2, "0")}.png`);
      const png = await page.screenshot({ type: "png", fullPage: true });
      writeFileSync(filePath, png);
      written.push(filePath);
    }
  } finally {
    await context.close();
  }

  return written;
}

type PseudoAuditState = {
  readonly label: string;
  readonly pseudos: readonly string[];
};

const CONTRAST_AUDIT_STATES: readonly PseudoAuditState[] = [
  { label: "resting", pseudos: [] },
  { label: "hover", pseudos: ["hover"] },
  { label: "focus-visible", pseudos: ["focus-visible", "focus"] },
  { label: "active", pseudos: ["active"] },
  { label: "hover+active", pseudos: ["hover", "active"] },
];

const RESTING_ONLY_STATE: readonly PseudoAuditState[] = [{ label: "resting", pseudos: [] }];

/**
 * Measures real browser-computed WCAG 2.1 contrast ratios for visible elements matching
 * `selector` across the requested CSS pseudo-class states.
 */
async function auditElementContrast(
  page: Page,
  theme: "dark" | "light",
  selector: string,
  states: readonly PseudoAuditState[],
  requireMatch = false,
): Promise<readonly string[]> {
  const targets = await page.evaluate((sel) => {
    const controls = [...document.querySelectorAll<HTMLElement>(sel)];

    const seen = new Set<HTMLElement>();
    const list: Array<{ readonly idx: number; readonly label: string }> = [];

    for (const el of controls) {
      if (seen.has(el)) continue;
      seen.add(el);

      if (el instanceof HTMLButtonElement && el.disabled) continue;

      if (el.getAttribute("aria-disabled") === "true") continue;

      const style = getComputedStyle(el);

      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) < 0.9)
        continue;

      const rect = el.getBoundingClientRect();

      if (rect.width === 0 || rect.height === 0) continue;

      const idx = list.length;
      el.setAttribute("data-contrast-idx", String(idx));

      const text = (el.innerText || el.getAttribute("aria-label") || el.className || el.tagName)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60);

      list.push({ idx, label: text });
    }

    return list;
  }, selector);

  if (targets.length === 0) {
    return requireMatch
      ? [`Contrast [${theme}]: expected visible element matching ${selector}`]
      : [];
  }

  const cdp = await page.context().newCDPSession(page);
  const issues: string[] = [];

  await page.evaluate(() => {
    const style = document.createElement("style");
    style.setAttribute("data-contrast-audit-freeze", "1");
    style.textContent = "* { transition: none !important; animation: none !important; }";
    document.head.appendChild(style);
    void document.body.offsetHeight;
  });

  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");

    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });

    for (const target of targets) {
      const { nodeId } = await cdp.send("DOM.querySelector", {
        nodeId: root.nodeId,
        selector: `[data-contrast-idx="${target.idx}"]`,
      });

      if (!nodeId) continue;

      try {
        for (const state of states) {
          await cdp.send("CSS.forcePseudoState", {
            nodeId,
            forcedPseudoClasses: [...state.pseudos],
          });

          const measurement = await page.evaluate(
            ({ idx, fallbackBg }) => {
              const el = document.querySelector<HTMLElement>(`[data-contrast-idx="${idx}"]`);

              if (!el) return null;

              const canvas = document.createElement("canvas");
              canvas.width = 1;
              canvas.height = 1;
              const ctx = canvas.getContext("2d", { willReadFrequently: true });

              if (!ctx) return null;

              const parseRgba = (color: string): [number, number, number, number] => {
                ctx.clearRect(0, 0, 1, 1);
                ctx.fillStyle = "rgba(0, 0, 0, 0)";
                ctx.fillStyle = color;
                ctx.fillRect(0, 0, 1, 1);
                const d = ctx.getImageData(0, 0, 1, 1).data;

                return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, (d[3] ?? 0) / 255];
              };

              const layers: Array<[number, number, number, number]> = [];
              let cur: HTMLElement | null = el;

              while (cur) {
                const bg = parseRgba(getComputedStyle(cur).backgroundColor);

                if (bg[3] > 0) {
                  layers.push(bg);

                  if (bg[3] >= 0.999) break;
                }

                cur = cur.parentElement;
              }

              let [r, g, b] = [fallbackBg[0] ?? 0, fallbackBg[1] ?? 0, fallbackBg[2] ?? 0];

              for (let i = layers.length - 1; i >= 0; i -= 1) {
                const [lr, lg, lb, la] = layers[i] ?? [0, 0, 0, 0];
                r = lr * la + r * (1 - la);
                g = lg * la + g * (1 - la);
                b = lb * la + b * (1 - la);
              }

              const fgRaw = parseRgba(getComputedStyle(el).color);
              const fr = fgRaw[0] * fgRaw[3] + r * (1 - fgRaw[3]);
              const fg = fgRaw[1] * fgRaw[3] + g * (1 - fgRaw[3]);
              const fb = fgRaw[2] * fgRaw[3] + b * (1 - fgRaw[3]);

              const lum = (cr: number, cg: number, cb: number) => {
                const c = [cr, cg, cb].map((v) => {
                  const s = Math.min(1, Math.max(0, v / 255));

                  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
                });

                return 0.2126 * (c[0] ?? 0) + 0.7152 * (c[1] ?? 0) + 0.0722 * (c[2] ?? 0);
              };

              const l1 = lum(fr, fg, fb);
              const l2 = lum(r, g, b);
              const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

              return {
                ratio,
                fg: `rgb(${Math.round(fr)}, ${Math.round(fg)}, ${Math.round(fb)})`,
                bg: `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`,
              };
            },
            { idx: target.idx, fallbackBg: theme === "dark" ? [23, 23, 23] : [255, 255, 255] },
          );

          if (measurement && measurement.ratio < 4.5) {
            issues.push(
              `Contrast [${theme}] "${target.label}" (${state.label}): ${measurement.ratio.toFixed(2)}:1 < 4.5:1 (fg=${measurement.fg}, bg=${measurement.bg})`,
            );
          }
        }
      } finally {
        await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
      }
    }
  } finally {
    await page.evaluate(() => {
      document.querySelector('[data-contrast-audit-freeze="1"]')?.remove();

      for (const el of document.querySelectorAll("[data-contrast-idx]")) {
        el.removeAttribute("data-contrast-idx");
      }
    });
    await cdp.detach();
  }

  return issues;
}

/**
 * Measures real browser-computed WCAG 2.1 contrast ratios for every visible, enabled control
 * inside `/search` surfaces across resting, `:hover`, `:focus-visible`, and `:active` states.
 */
async function auditSearchButtonContrast(
  page: Page,
  theme: "dark" | "light",
): Promise<readonly string[]> {
  return auditElementContrast(
    page,
    theme,
    [
      ".guest-search button:not(.guest-photo-trigger):not([data-slot='checkbox'])",
      ".guest-search a.guest-btn-primary",
      ".guest-search dialog.saved-dialog button:not([data-slot='checkbox'])",
      ".guest-search dialog.saved-dialog a.saved-btn-primary",
      ".guest-location-dialog button:not([data-slot='checkbox'])",
      ".guest-location-dialog a.guest-btn-primary",
      '[data-slot="dialog-content"] button:not([data-slot="checkbox"])',
    ].join(", "),
    CONTRAST_AUDIT_STATES,
  );
}

/**
 * Measures real browser-computed WCAG 2.1 contrast ratios for destructive alerts, headings,
 * and interactive destructive buttons across resting and interactive pseudo-states.
 */
async function auditDestructiveContrast(
  page: Page,
  theme: "dark" | "light",
): Promise<readonly string[]> {
  const staticIssues = await auditElementContrast(
    page,
    theme,
    '[role="alert"], .text-destructive:not(button):not(a)',
    RESTING_ONLY_STATE,
    true,
  );

  const buttonIssues = await auditElementContrast(
    page,
    theme,
    'button.text-destructive, button[aria-label^="Delete"]',
    CONTRAST_AUDIT_STATES,
  );

  return [...staticIssues, ...buttonIssues];
}

const SEARCH_CONTRAST_THEMES: readonly ("light" | "dark")[] = ["light", "dark"];

/**
 * Dedicated light + dark contrast sweep covering every primary and pressed search surface
 * (QuickSaveAlertCard, Load more, empty Clear filters, fallback Show full-service results,
 * error Try again, zero-result Get arrival alerts, open filters, Unlock filters, Save search
 * dialog, Advanced search dialog, Distance location dialog, upgrade & locked notices).
 */
const SEARCH_CONTRAST_MATRIX: readonly StateCase[] = SEARCH_CONTRAST_THEMES.flatMap((theme) => [
  {
    name: `contrast-search-quicksave-loadmore-filters-${theme}`,
    path: "/search?q=civic",
    viewport: DESKTOP,
    theme,
    signedIn: true,
    savedPayload: SAVED_EMPTY,
    searchPayload: {
      viewer: "full",
      nbHits: 50,
      extraFullServiceCount: 0,
      hits: Array.from({ length: 8 }, (_, round) =>
        SAMPLE_CARDS.map((card, idx) => ({ ...card, objectID: `v-qs-${round}-${idx}` })),
      ).flat(),
    },
    expectText: "Save this and alert me",
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.locator(".guest-quick-save button.guest-btn-primary").waitFor();
      await page.locator("button.guest-load-more").waitFor();
    },
  },
  {
    name: `contrast-search-guest-filters-unlock-${theme}`,
    path: "/search?q=civic",
    viewport: DESKTOP,
    theme,
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 500,
      extraFullServiceCount: 0,
      hits: Array.from({ length: 8 }, (_, round) =>
        SAMPLE_CARDS.map((card, idx) => ({ ...card, objectID: `v-gu-${round}-${idx}` })),
      ).flat(),
    },
    expectText: "Unlock filters",
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.locator("button.guest-filters-unlock").waitFor();
      await page.locator(".guest-upgrade button.guest-btn-primary").waitFor();
    },
  },
  {
    name: `contrast-search-empty-clear-${theme}`,
    path: "/search?q=nonexistent&minYear=2020",
    viewport: DESKTOP,
    theme,
    signedIn: true,
    searchPayload: {
      viewer: "full",
      nbHits: 0,
      extraFullServiceCount: 0,
      hits: [],
    },
    expectText: "Clear filters",
  },
  {
    name: `contrast-search-fallback-fullservice-${theme}`,
    path: "/search?q=civic",
    viewport: DESKTOP,
    theme,
    signedIn: true,
    searchPayload: {
      viewer: "full",
      nbHits: 0,
      extraFullServiceCount: 42,
      hits: [],
    },
    expectText: "Show full-service results",
  },
  {
    name: `contrast-search-error-retry-${theme}`,
    path: "/search?q=broken",
    viewport: DESKTOP,
    theme,
    signedIn: true,
    searchStatus: 503,
    expectText: "Try again",
  },
  {
    name: `contrast-search-zero-alerts-${theme}`,
    path: "/search?q=civic",
    viewport: DESKTOP,
    theme,
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 0,
      extraFullServiceCount: 0,
      hits: [],
    },
    expectText: "Get arrival alerts",
  },
  {
    name: `contrast-search-save-dialog-${theme}`,
    path: "/search?q=civic&saveSearch=1",
    viewport: DESKTOP,
    theme,
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Search name",
  },
  {
    name: `contrast-search-advanced-dialog-${theme}`,
    path: "/search?q=civic",
    viewport: DESKTOP,
    theme,
    signedIn: true,
    searchPayload: FULL_SEARCH,
    expectText: "Search inventory",
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: "Advanced search" }).click();
    },
  },
  {
    name: `contrast-search-location-dialog-${theme}`,
    path: "/search",
    viewport: DESKTOP,
    theme,
    signedIn: false,
    searchPayload: {
      viewer: "guest",
      nbHits: 3,
      extraFullServiceCount: 0,
      hits: SAMPLE_CARDS,
    },
    expectText: "Save location",
    interact: async (page) => {
      await page.getByRole("button", { name: /^Filters/u }).click();
      await page.getByRole("button", { name: /Set location|ZIP/u }).click();
    },
  },
  {
    name: `contrast-subscribe-destructive-alerts-${theme}`,
    path: "/subscribe?tier=full&interval=monthly&declined=prepaid",
    viewport: DESKTOP,
    theme,
    signedIn: true,
    billingOverview: "none",
    expectText: "Prepaid cards do not work for subscriptions.",
    checkDestructiveContrast: true,
    interact: async (page) => {
      await page.getByRole("button", { name: /Continue to (?:Polar )?checkout|Start 7/u }).click();
      await page.getByText("Check the box above to confirm renewal terms and continue.").waitFor();
    },
  },
  {
    name: `contrast-settings-destructive-button-${theme}`,
    path: "/settings/account",
    viewport: DESKTOP,
    theme,
    signedIn: true,
    expectText: "Delete account",
    checkDestructiveContrast: true,
    interact: async (page) => {
      await page.locator("#delete-confirm").fill("DELETE");
      await page.locator("button.text-destructive:not(:disabled)").waitFor();
    },
  },
]);

function readSheetsDir(): string | null {
  const flagIndex = process.argv.indexOf("--sheets");
  const nextArg = flagIndex !== -1 ? process.argv[flagIndex + 1] : undefined;

  if (nextArg) return nextArg;

  return process.env.UI_STATE_SHEETS_DIR?.trim() || null;
}

const started = performance.now();
const sheetsDir = readSheetsDir();
const executablePath = findChromiumExecutable();

const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : undefined),
});

try {
  const results: CaseOutcome[] = [];
  const batchSize = 5;

  for (let i = 0; i < CASES.length; i += batchSize) {
    const batch = CASES.slice(i, i + batchSize);

    const batchResults = await Promise.all(
      batch.map((entry) => runCase(browser, entry, sheetsDir !== null)),
    );

    results.push(...batchResults);
  }

  if (sheetsDir) {
    const files = await writeSpriteSheets(browser, results, sheetsDir);
    console.log(`\nSprite sheets written (${files.length}):`);

    for (const file of files) console.log(`  ${file}`);
  }

  const contrastResults: CaseOutcome[] = [];

  for (let i = 0; i < SEARCH_CONTRAST_MATRIX.length; i += batchSize) {
    const batch = SEARCH_CONTRAST_MATRIX.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map((entry) => runCase(browser, entry, false)));
    contrastResults.push(...batchResults);
  }

  const elapsed = ((performance.now() - started) / 1000).toFixed(2);
  const allResults = [...results, ...contrastResults];
  const failed = allResults.filter((r) => r.failures.length > 0);

  for (const r of allResults) {
    const icon = r.failures.length === 0 ? "✓" : "✗";
    console.log(`${icon} ${r.name}`);

    for (const f of r.failures) console.log(`    - ${f}`);
  }

  console.log(
    `\nUI state matrix: ${results.length - results.filter((r) => r.failures.length > 0).length}/${results.length} states + ${contrastResults.length - contrastResults.filter((r) => r.failures.length > 0).length}/${contrastResults.length} light/dark search contrast sweeps passed in ${elapsed}s`,
  );

  if (failed.length > 0) process.exit(1);
} finally {
  await browser.close();
}
