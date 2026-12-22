import { deepStrictEqual, equal, ok } from "node:assert/strict";
import dashboard from "@junkyard-index/hosted-cloud-web/server";
import { SavedSearchCommand, type SavedSearchRow } from "@junkyard-index/search/saved-search";
import { Schema } from "effect";
import {
  chromium,
  devices,
  webkit,
  type Browser,
  type BrowserContextOptions,
} from "playwright-core";

const origin = "http://dashboard-fixture.test";
const assets = new URL("../dist/client/", import.meta.url);

const seed: SavedSearchRow = {
  id: "existing",
  name: "My parts",
  query: "ford",
  filters: { salvageYards: ["North, Inc."], sortBy: "newest" },
  emailAlertsEnabled: false,
  discordAlertsEnabled: false,
};

type Tier = "guest" | "free" | "unconfirmed" | "lite" | "full";

async function judge(
  browser: Browser,
  options: BrowserContextOptions,
  tier: Tier,
  owner: "vercel" | "candidate",
) {
  const page = await browser.newPage({ ...options, serviceWorkers: "block" });
  const rows = new Map([[seed.id, seed]]);
  const commands: SavedSearchCommand[] = [];
  const errors: string[] = [];
  let reads = 0;
  let failNext = false;
  let blocked = 0;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (
      /hydrat|Minified React error #(?:418|423|425)/iu.test(message.text()) &&
      message.type() === "error"
    )
      errors.push(message.text());
  });
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());

    if (url.origin !== origin) {
      blocked++;

      return route.abort();
    }

    if (url.pathname === "/api/dashboard/saved-searches") {
      if (req.method() === "GET") {
        reads++;

        return route.fulfill({
          json:
            owner === "vercel"
              ? { owner }
              : { owner, tier, discordReady: false, searches: [...rows.values()] },
        });
      }

      equal(req.method(), "POST");
      equal(owner, "candidate");
      const c = Schema.decodeUnknownSync(SavedSearchCommand)(req.postDataJSON());
      commands.push(c);

      if (failNext) {
        failNext = false;

        return route.fulfill({ status: 503, json: { message: "Try saving again." } });
      }

      let id: string;

      switch (c.action) {
        case "create":
          id = "created";
          break;
        case "copy":
          id = "copy";
          break;
        default:
          id = c.id;
      }

      if (c.action === "create" || c.action === "update") {
        const prior = rows.get(id);
        rows.set(id, {
          id,
          name: c.name,
          query: c.query,
          filters: c.filters,
          emailAlertsEnabled: c.emailAlertsEnabled ?? prior?.emailAlertsEnabled ?? false,
          discordAlertsEnabled: c.discordAlertsEnabled ?? prior?.discordAlertsEnabled ?? false,
        });
      } else if (c.action === "copy") {
        const prior = rows.get(c.id);
        ok(prior);
        rows.set(id, {
          ...prior,
          id,
          name: c.name,
          emailAlertsEnabled: false,
          discordAlertsEnabled: false,
        });
      } else if (c.action === "delete") rows.delete(id);
      else {
        const prior = rows.get(id);
        ok(prior);
        rows.set(id, {
          ...prior,
          [c.channel === "email" ? "emailAlertsEnabled" : "discordAlertsEnabled"]: c.enabled,
        });
      }

      return route.fulfill({ json: { id } });
    }

    equal(req.method(), "GET");
    const browse = { regions: [], makes: [] };

    if (url.pathname === "/api/bounties/nearby")
      return route.fulfill({ json: { count: 0, maxBountyCents: 0, topBounty: null } });

    if (url.pathname === "/api/dashboard/search-browse") return route.fulfill({ json: browse });

    if (url.pathname === "/api/dashboard/search-filters")
      return route.fulfill({
        json: {
          makes: [],
          colors: [],
          states: [],
          yards: [],
          sources: [],
          drivetrains: [],
          transmissions: [],
          engines: [],
          trims: [],
        },
      });

    if (url.pathname === "/api/dashboard/search")
      return route.fulfill({
        json: { viewer: tier, nbHits: 0, hits: [], extraFullServiceCount: 0 },
      });

    if (
      req.resourceType() === "document" &&
      (url.pathname === "/search" ||
        url.pathname === "/settings/searches" ||
        /^\/saved-searches\/[^/]+\/edit$/u.test(url.pathname))
    ) {
      const response = await dashboard.fetch(
        new Request(url, { headers: { "user-agent": options.userAgent ?? "Mozilla/5.0" } }),
        { context: { apiFetch: () => Promise.resolve(Response.json(browse)) } },
      );

      equal(response.status, 200);

      return route.fulfill({ contentType: "text/html", body: await response.text() });
    }

    if (/^\/assets\/[\w.-]+$/u.test(url.pathname)) {
      const file = Bun.file(new URL(url.pathname.slice(1), assets));

      if (await file.exists())
        return route.fulfill({
          contentType: file.type,
          body: Buffer.from(await file.arrayBuffer()),
        });
    }

    return route.abort();
  });

  try {
    await page.addInitScript(() => {
      localStorage.setItem(
        "junkyard-index:location-preference",
        JSON.stringify({ mode: "zip", zipCode: "95201", lat: 37.95, lng: -121.29 }),
      );
    });
    await page.goto(origin + "/search?q=civic&yards%5B%5D=North%2C+Inc.&owner=candidate&radius=50");
    await page.getByRole("heading", { name: "No vehicles found" }).waitFor();
    const save = page.getByRole("link", { name: "Save search", exact: true });

    if (tier === "guest") {
      equal(reads, 0);
      ok((await save.getAttribute("href"))?.startsWith("/auth/sign-in?"));
    } else if (owner === "vercel") {
      ok((await save.getAttribute("href"))?.startsWith("https://junkyardindex.com/search?"));
      await page.waitForFunction(() =>
        document.querySelector("a[href='https://junkyardindex.com/settings/searches']"),
      );
    } else {
      const menu = page.locator('summary[aria-label="Open 1 saved searches"]');
      await menu.click();
      const paid = tier === "lite" || tier === "full";
      equal(await page.getByRole("link", { name: "My parts", exact: true }).count(), Number(paid));
      await menu.click();
      await save.click();

      if (!paid) {
        await page.getByRole("heading", { name: "Unlock Saved Searches" }).waitFor();
        equal(await page.getByRole("textbox", { name: "Search name" }).count(), 0);
        await page.goto(origin + "/saved-searches/existing/edit");
        equal(await page.getByLabel("Search name").isDisabled(), true);
        equal(await page.getByRole("button", { name: "Save changes" }).count(), 0);
      } else {
        const dialog = page.getByRole("dialog", { name: "Save search", exact: true });
        await dialog.getByLabel("Search name").fill("New search");
        const alerts = dialog.getByRole("checkbox", { name: "Get alerts when new vehicles match" });
        equal(await alerts.isDisabled(), tier !== "full");

        if (tier === "full") {
          await alerts.check();
          equal(await dialog.getByLabel("Email alerts").isChecked(), true);
          equal(await dialog.getByLabel("Discord alerts").isDisabled(), true);
        }

        const submit = dialog.getByRole("button", { name: "Save search", exact: true });
        failNext = true;
        await submit.click();
        await dialog.getByRole("alert").waitFor();
        equal(await dialog.getByLabel("Search name").inputValue(), "New search");
        await submit.click();
        await dialog.waitFor({ state: "detached" });
        const created = rows.get("created");
        ok(created);
        deepStrictEqual(created.filters.salvageYards, ["North, Inc."]);
        deepStrictEqual(created.filters.near, { lat: 37.95, lng: -121.29, radiusMiles: 50 });
        equal(created.emailAlertsEnabled, tier === "full");
        await page.goto(origin + "/settings/searches");
        const listing = page.getByRole("article", { name: "New search", exact: true });
        await listing.getByRole("link", { name: "Edit saved search New search" }).click();
        await page.getByLabel("Search name").fill("Renamed search");
        await page.getByRole("button", { name: "Save changes" }).click();
        await page.getByRole("article", { name: "Renamed search" }).waitFor();
        deepStrictEqual(rows.get("created")?.filters, created.filters);

        if (tier === "full") {
          const row = page.getByRole("article", { name: "Renamed search" });
          await row.locator("summary").click();

          const refreshed = page.waitForResponse(
            (res) =>
              res.url().endsWith("/api/dashboard/saved-searches") &&
              res.request().method() === "GET",
          );

          await row.getByRole("checkbox", { name: "Email alerts for Renamed search" }).click();
          await refreshed;
          equal(rows.get("created")?.emailAlertsEnabled, false);
        }

        await page.getByRole("link", { name: "Edit saved search Renamed search" }).click();
        await page.getByRole("button", { name: "Copy search" }).click();
        await page.getByRole("button", { name: "Save copy" }).click();
        await page.getByRole("article", { name: "Renamed search (copy)" }).waitFor();
        equal(rows.get("copy")?.emailAlertsEnabled, false);
        await page.getByRole("link", { name: "Edit saved search Renamed search (copy)" }).click();
        await page
          .getByRole("button", { name: "Delete saved search Renamed search (copy)" })
          .click();
        const confirm = page.getByRole("dialog", { name: "Delete saved search" });
        await confirm.getByRole("button", { name: "Delete search" }).click();
        await page.getByRole("article", { name: "Renamed search", exact: true }).waitFor();
        equal(rows.has("copy"), false);
        await page.goto(origin + "/search?q=Austin%2FMg%2FTriumph&saveSearch=1");
        const malformed = page.getByRole("dialog", { name: "Save search" });
        await malformed.getByLabel("Search name").fill("Malformed VIN");
        const writesBefore = commands.length;
        await malformed.getByRole("button", { name: "Save search", exact: true }).click();
        await malformed
          .getByText("Enter a complete 17-position VIN pattern or use keywords.")
          .waitFor();
        equal(commands.length, writesBefore);
        await page.goto(origin + "/saved-searches/other-account/edit");
        await page.getByRole("heading", { name: "Saved search not found" }).waitFor();
      }
    }

    deepStrictEqual(errors, []);

    return {
      engine: browser.browserType().name(),
      tier,
      owner,
      reads,
      commands: commands.map((command) => command.action),
      blockedExternal: blocked,
      hydrationErrors: errors.length,
    };
  } finally {
    await page.close();
  }
}

for (const [engine, options] of [
  [chromium, { viewport: { width: 1280, height: 900 } }],
  [webkit, devices["iPhone 13"]],
] as const) {
  const browser = await engine.launch();

  try {
    for (const tier of ["guest", "free", "unconfirmed", "lite", "full"] as const)
      console.log(JSON.stringify(await judge(browser, options, tier, "candidate")));
    console.log(JSON.stringify(await judge(browser, options, "full", "vercel")));
  } finally {
    await browser.close();
  }
}
