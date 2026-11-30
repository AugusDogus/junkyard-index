import type { BrowserContext } from "playwright-core";
import type { FixtureVehicle } from "./fixture";
import type { FlowFn, Walk } from "./harness";
import { FAKE_SIGNED_IN_COOKIE } from "./local-server";
import {
  cardTitles,
  checkFormFontSizes,
  checkHeaderPinned,
  checkPressOutsideCloses,
  historyLength,
  historyLog,
  probeChrome,
  queryOf,
  scrollTo,
  searchbox,
  settle,
  submitSearch,
} from "./probes";

/** A circle avatar, inline so the header photo needs no network. */
const AVATAR =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#2f6f5e"/><circle cx="32" cy="26" r="12" fill="#e9e4d8"/><rect x="12" y="42" width="40" height="22" rx="11" fill="#e9e4d8"/></svg>`,
  );

export const FAKE_USER = {
  id: "walkthrough_user",
  name: "Walkthrough Buyer",
  email: "buyer@example.invalid",
  image: AVATAR,
};

const SAVED_SEARCH = {
  id: "walkthrough_saved_search",
  userId: FAKE_USER.id,
  name: "Volvo classics",
  query: "Volvo",
  filters: { yardTypes: [], minYear: 1963, maxYear: 2000, sortBy: "newest" },
  emailAlertsEnabled: false,
  discordAlertsEnabled: false,
};

function fakes(vehicles: readonly FixtureVehicle[]): Record<string, unknown> {
  const distinct = (values: string[]) =>
    [...new Set(values.filter(Boolean))].sort();
  return {
    "savedSearches.list": [SAVED_SEARCH],
    "subscription.getAccountOverview": { kind: "active", tier: "full" },
    "user.getNotificationSettings": {
      hasDiscordLinked: false,
      discordAppInstalled: false,
    },
    "user.getLocationPreference": {
      hasPreference: false,
      mode: null,
      zipCode: null,
      lat: null,
      lng: null,
    },
    "search.filterOptions": {
      makes: distinct(vehicles.map((vehicle) => vehicle.make)),
      colors: distinct(vehicles.map((vehicle) => vehicle.color)),
      states: distinct(vehicles.map((vehicle) => vehicle.state)),
      salvageYards: distinct(vehicles.map((vehicle) => vehicle.locationName)),
    },
    "status.searchCapabilities": {
      makeAliasesReady: true,
      vinPatternSearchReady: true,
      booleanOrSearchReady: true,
      newestSortReady: true,
    },
  };
}

/** tRPC's httpBatchStreamLink answer: a head line, then one line per procedure. */
function streamBody(
  procedures: string[],
  data: Record<string, unknown>,
): string {
  const head: Record<number, unknown> = {};
  const lines: unknown[] = [];
  procedures.forEach((name, index) => {
    head[index] = [[0], [null, 0, index]];
    lines.push({ json: [index, 0, [[{ result: { data: data[name] } }]]] });
  });
  return `${[{ json: head }, ...lines].map((line) => JSON.stringify(line)).join("\n")}\n`;
}

/**
 * Fakes the browser's session and every tRPC call, so signed-in pages run
 * against the local build without an account, Polar or a database user.
 * A call with no fake fails its check instead of reaching the server.
 */
export async function fakeSignedIn(
  context: BrowserContext,
  walk: Walk,
  vehicles: readonly FixtureVehicle[],
): Promise<() => void> {
  const data = fakes(vehicles);
  const now = new Date().toISOString();
  const session = {
    session: {
      id: "walkthrough_session",
      userId: FAKE_USER.id,
      token: "walkthrough",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      createdAt: now,
      updatedAt: now,
    },
    user: { ...FAKE_USER, emailVerified: true, createdAt: now, updatedAt: now },
  };
  const unfaked = new Set<string>();
  // The build's scaffold renders signed in only for requests with this cookie.
  await context.addCookies([
    { name: FAKE_SIGNED_IN_COOKIE, value: "1", url: walk.run.baseUrl },
  ]);
  await context.route("**/api/auth/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/get-session")) return route.fulfill({ json: session });
    unfaked.add(`auth ${path}`);
    return route.fulfill({
      status: 403,
      json: {
        error:
          "The walkthrough never calls auth endpoints besides get-session.",
      },
    });
  });
  await context.route("**/api/trpc/**", (route) => {
    const url = new URL(route.request().url());
    const procedures = url.pathname.replace(/^.*\/api\/trpc\//, "").split(",");
    const missing = procedures.filter((name) => !(name in data));
    if (missing.length > 0 || route.request().method() !== "GET") {
      for (const name of missing.length > 0 ? missing : procedures)
        unfaked.add(`trpc ${name}`);
      return route.fulfill({
        status: 404,
        json: {
          error: `The walkthrough has no fake for ${procedures.join(",")}`,
        },
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/jsonl",
      body: streamBody(procedures, data),
    });
  });
  return () => {
    walk.check(
      "every signed-in call was faked",
      unfaked.size === 0,
      unfaked.size === 0
        ? "Session and tRPC calls all came from fakes."
        : `Unfaked: ${[...unfaked].join(", ")}`,
      undefined,
      [],
    );
  };
}

async function openSignedInSearch(walk: Walk) {
  const { page } = walk;
  const response = await page.goto(walk.url("/search"), { waitUntil: "load" });
  walk.check(
    "signed-in search page loads",
    (response?.status() ?? 0) < 400,
    `HTTP ${response?.status() ?? "none"}`,
  );
  await page
    .getByRole("button", { name: /saved searches|Saved \(1\)/i })
    .waitFor({ timeout: 30_000 });
  await settle(page, 800);
}

const savedSearches: FlowFn = async (walk) => {
  const { page } = walk;
  await openSignedInSearch(walk);
  await submitSearch(page, "Saab");
  if (walk.iPhoneWebKit) {
    await page
      .getByRole("button", { name: /saved searches|Saved \(1\)/i })
      .tap();
    const menu = page.getByRole("menu");
    await menu.waitFor();
    await settle(page, 400);
    await checkPressOutsideCloses(walk, menu, "Saved searches");
  }
  await scrollTo(page, 700);
  const before = await probeChrome(page);
  const startUrl = page.url();
  const startLength = await historyLength(page);
  const logStart = (await historyLog(page)).length;
  await page
    .getByRole("button", { name: /saved searches|Saved \(1\)/i })
    .click();
  await page.getByRole("menu").waitFor();
  await settle(page, 500);
  await walk.step("saved-open-after-scroll");
  checkHeaderPinned(
    walk,
    "with Saved searches open after scrolling",
    await probeChrome(page),
    before,
  );

  const since = Date.now();
  await page.getByRole("menuitem", { name: /Volvo classics/ }).click();
  await page
    .waitForFunction(
      () => new URL(location.href).searchParams.get("q") === "Volvo",
      null,
      { timeout: 15_000 },
    )
    .catch(() => undefined);
  await settle(page, 2500);
  await walk.step("saved-search-opened");
  const writes = (await historyLog(page))
    .slice(logStart)
    .filter((entry) => entry.kind !== "popstate");
  const distinct = [...new Set(writes.map((entry) => entry.url))];
  const added = (await historyLength(page)) - startLength;
  walk.check(
    "opening a saved search writes one URL and one history entry",
    distinct.length === 1 && added === 1 && queryOf(page.url()) === "Volvo",
    `${writes.length} history writes over ${distinct.length} distinct URLs, ${added} entries added; final ${page.url()}`,
    { writes, startUrl },
  );
  const titles = await cardTitles(page);
  const volvoSearches = walk
    .queriesSince(since)
    .filter((query) => query.query === "Volvo" && query.hitsPerPage > 0);
  walk.check(
    "the saved search's results show",
    titles.length > 0 &&
      titles.every((title) => /volvo/i.test(title)) &&
      volvoSearches.length > 0,
    `${titles.length} cards (${titles.slice(0, 2).join(" | ")}); ${volvoSearches.length} Volvo searches`,
  );
  await page.goBack({ waitUntil: "commit" });
  await settle(page, 1500);
  await walk.step("saved-search-back");
  const backTitles = await cardTitles(page);
  walk.check(
    "one Back returns to the search before",
    page.url() === startUrl &&
      (await searchbox(page).inputValue()) === "Saab" &&
      /saab/i.test(backTitles[0] ?? ""),
    `after Back: ${page.url()} (wanted ${startUrl}), first card ${JSON.stringify(backTitles[0] ?? "")}`,
  );
};

const accountMenu: FlowFn = async (walk) => {
  const { page } = walk;
  await openSignedInSearch(walk);
  const trigger = page
    .locator("header")
    .getByRole("button")
    .filter({ has: page.locator("img") })
    .first();
  await trigger.waitFor();
  const avatar = await trigger.evaluate((button) => {
    const image = button.querySelector("img");
    const outer = button.getBoundingClientRect();
    const inner = image?.getBoundingClientRect();
    return {
      inside:
        !!inner &&
        inner.left >= outer.left - 0.5 &&
        inner.right <= outer.right + 0.5 &&
        inner.top >= outer.top - 0.5 &&
        inner.bottom <= outer.bottom + 0.5,
      button: { width: outer.width, height: outer.height },
    };
  });
  walk.check(
    "avatar photo sits inside its ring",
    avatar.inside,
    JSON.stringify(avatar),
  );

  if (walk.device === "phone") await trigger.tap();
  else await trigger.click();
  const menu = page.getByRole("menu");
  await menu.waitFor();
  await settle(page, 400);
  await walk.step("account-menu-open");
  const items = (await menu.getByRole("menuitem").allInnerTexts())
    .map((text) => text.trim())
    .filter(Boolean);
  walk.check(
    "account menu ends with Sign out",
    items.at(-1) === "Sign out",
    `items in order: ${items.join(" > ")}`,
    items,
  );
  // Close as a pointer user does: press outside, on the header's empty middle.
  // When the press did not close it, Escape did, so the pointer focus check would mislead.
  if (await checkPressOutsideCloses(walk, menu, "the account menu")) {
    const pointerRing = await trigger.evaluate((button) =>
      button.matches(":focus-visible"),
    );
    walk.check(
      "no focus ring on the avatar after a click",
      !pointerRing,
      pointerRing
        ? "The avatar shows its focus ring after a pointer open and close."
        : "No ring after a pointer open and close.",
    );
  }
  await trigger.focus();
  await page.keyboard.press("Enter");
  await menu.waitFor();
  await page.keyboard.press("Escape");
  await settle(page, 400);
  await walk.step("account-menu-closed-keyboard");
  const keyboardRing = await trigger.evaluate(
    (button) =>
      document.activeElement === button && button.matches(":focus-visible"),
  );
  walk.check(
    "keyboard close returns focus to the avatar with a ring",
    keyboardRing,
    keyboardRing
      ? "Focus and ring returned to the avatar."
      : "Focus did not return to the avatar with a visible ring.",
  );
};

const saveDialog: FlowFn = async (walk) => {
  const { page } = walk;
  await openSignedInSearch(walk);
  await submitSearch(page, "honda civic");
  await page.getByRole("button", { name: "Save search" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Save search" });
  await dialog.waitFor();
  await settle(page, 500);
  await walk.step("save-search-dialog");
  if (walk.iPhoneWebKit)
    await checkFormFontSizes(walk, "in the Save search dialog");
  const name = await dialog
    .getByLabel("Name")
    .inputValue()
    .catch(() => "");
  const box = await dialog.boundingBox();
  const viewport = page.viewportSize();
  walk.check(
    "Save search dialog opens with a name field inside the viewport",
    !!box &&
      !!viewport &&
      box.x >= 0 &&
      box.x + box.width <= viewport.width + 0.5 &&
      (await dialog.getByLabel("Name").count()) > 0,
    `name ${JSON.stringify(name)}, dialog ${box ? `${Math.round(box.width)}x${Math.round(box.height)} at ${Math.round(box.x)},${Math.round(box.y)}` : "missing"}`,
  );
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
};

/** Signed-in flows, run against the local production build. */
export const SIGNED_IN_FLOWS: Record<string, FlowFn> = {
  "saved-searches": savedSearches,
  "account-menu": accountMenu,
  "save-dialog": saveDialog,
};
