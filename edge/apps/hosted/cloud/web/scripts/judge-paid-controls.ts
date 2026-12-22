import { deepStrictEqual, equal, ok } from "node:assert/strict";
import dashboard from "@junkyard-index/hosted-cloud-web/server";
import type { SearchFilterOptions } from "@junkyard-index/search/filter-options";
import {
  chromium,
  devices,
  webkit,
  type Browser,
  type BrowserContextOptions,
  type Page,
} from "playwright-core";

const origin = "http://dashboard-fixture.test";
const client = new URL("../dist/client/", import.meta.url);
const browse = { regions: [], makes: [] };

const suggestions: SearchFilterOptions = {
  makes: ["HONDA", "FORD"],
  colors: ["Blue", "Red"],
  states: ["CA", "NY"],
  yards: ["Pick-n-Pull, Stockton", "East Yard"],
  sources: ["row52", "pyp"],
  drivetrains: ["AWD", "4WD"],
  transmissions: ["Manual", "Automatic"],
  engines: ["Turbo", "V8+"],
  trims: ["GTI", "XLT"],
};

async function openFacet(page: Page, mobile: boolean, name: string) {
  if (mobile) await page.getByRole("button", { name: "Add filter", exact: true }).click();
  await page.getByRole("button", { name, exact: true }).click();
}

async function verify(
  browser: Browser,
  options: BrowserContextOptions,
  viewer: "guest" | "free" | "lite" | "full" | "unconfirmed",
) {
  const page = await browser.newPage({ ...options, serviceWorkers: "block" });
  const calls: string[] = [];
  const errors: string[] = [];
  let attempts = 0;
  let writes = 0;
  let blockedExternal = 0;
  const paid = viewer === "lite" || viewer === "full";
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      /hydrat|Minified React error #(?:418|423|425)/iu.test(message.text())
    )
      errors.push(message.text());
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (request.method() !== "GET") {
      writes++;

      return route.abort();
    }

    if (url.origin !== origin) {
      blockedExternal++;

      return route.abort();
    }

    if (url.pathname === "/api/dashboard/saved-searches")
      return route.fulfill({ json: { owner: "vercel" } });

    if (url.pathname === "/api/bounties/nearby")
      return route.fulfill({ json: { count: 0, maxBountyCents: 0, topBounty: null } });

    if (url.pathname === "/api/dashboard/search-browse") return route.fulfill({ json: browse });

    if (url.pathname === "/api/dashboard/search-filters") {
      attempts++;

      return route.fulfill(attempts === 1 ? { status: 503, body: "" } : { json: suggestions });
    }

    if (url.pathname === "/api/dashboard/search") {
      calls.push(url.search);

      return route.fulfill({ json: { viewer, hits: [], nbHits: 0, extraFullServiceCount: 0 } });
    }

    if (url.pathname === "/search" && request.resourceType() === "document") {
      const response = await dashboard.fetch(
        new Request(url, { headers: { "user-agent": options.userAgent ?? "Mozilla/5.0" } }),
        { context: { apiFetch: () => Promise.resolve(Response.json(browse)) } },
      );

      equal(response.status, 200);

      return route.fulfill({ contentType: "text/html", body: await response.text() });
    }

    if (/^\/assets\/[\w.-]+$/u.test(url.pathname)) {
      const file = Bun.file(new URL(url.pathname.slice(1), client));

      if (await file.exists())
        return route.fulfill({
          contentType: file.type,
          body: Buffer.from(await file.arrayBuffer()),
        });
    }

    return route.abort();
  });

  try {
    // Only the known dashboard API response can unlock editing on the candidate.
    await page.goto(origin + "/search?tier=full&q=ford");
    await page.getByRole("heading", { name: "No vehicles found" }).waitFor();
    equal(await page.getByRole("link", { name: "Get alerts" }).getAttribute("href"), "/pricing");
    equal(attempts, 0);
    await page.getByRole("button", { name: "Filters", exact: true }).click();

    if (!paid) {
      await page.getByRole("button", { name: "Advanced search, upgrade required" }).waitFor();
      equal(await page.getByRole("button", { name: "Make", exact: true }).count(), 0);
      equal(attempts, 0);
    } else {
      await openFacet(page, Boolean(options.isMobile), "Make");
      await page.getByRole("button", { name: "Retry loading filters" }).click();
      await page.getByRole("checkbox", { name: "HONDA", exact: true }).check();
      await page.waitForURL((url) => url.searchParams.get("makes[]") === "HONDA");
      await page.getByRole("button", { name: "Remove HONDA" }).waitFor({ state: "attached" });
      await openFacet(page, Boolean(options.isMobile), "Salvage yard");
      await page.getByRole("checkbox", { name: "Pick-n-Pull, Stockton" }).check();
      await page.waitForURL((url) => url.searchParams.get("yards[]") === "Pick-n-Pull, Stockton");
      await openFacet(page, Boolean(options.isMobile), "Inventory sources");
      const pyp = page.getByRole("checkbox", { name: "Pick Your Part (PYP)" });
      equal(await pyp.isChecked(), true);
      await pyp.uncheck();
      await page.waitForURL((url) => url.searchParams.get("sources[]") === "row52");
      const lastSource = page.getByRole("checkbox", { name: "Row52 / Pick-n-Pull" });
      await lastSource.click();
      equal(await lastSource.isChecked(), true);
      equal(new URL(page.url()).searchParams.get("sources[]"), "row52");
      await pyp.check();
      await page.waitForURL((url) => !url.searchParams.has("sources[]"));

      if (options.isMobile) await page.getByRole("button", { name: "Show results" }).click();

      const save = await page
        .getByRole("link", { name: "Save search", exact: true })
        .getAttribute("href");

      ok(save);
      const handoff = new URL(save);
      equal(handoff.origin, "https://junkyardindex.com");
      equal(handoff.searchParams.get("saveSearch"), "1");
      equal(handoff.searchParams.has("tier"), false);
      equal(handoff.searchParams.get("yards[]"), "Pick-n-Pull, Stockton");

      if (options.isMobile)
        await page.getByRole("button", { name: "Filters", exact: true }).click();
      await page.getByRole("button", { name: "Advanced search", exact: true }).click();
      const advanced = page.getByRole("dialog", { name: "Advanced search" });
      await advanced.getByRole("button", { name: "Advanced search", exact: true }).click();
      const raw = advanced.getByLabel("Search expression");
      await raw.fill("make:");
      await advanced.getByRole("button", { name: "Search inventory" }).click();
      await advanced.getByRole("alert").waitFor();
      equal(await raw.inputValue(), "make:");
      await raw.fill("make:HONDA OR make:FORD");
      await advanced.getByRole("button", { name: "Search builder" }).click();
      await advanced.getByRole("button", { name: "Add group" }).click();
      const condition = advanced.getByRole("group", { name: "New condition" });
      await condition.getByLabel("Make", { exact: true }).fill("VOLVO");
      equal(await advanced.getByRole("button", { name: "VIN search" }).isDisabled(), true);
      await condition.getByRole("button", { name: "Apply condition" }).click();
      const group = advanced.getByRole("region", { name: "Condition group" });
      await group.getByRole("button", { name: "Edit condition 1: Make is VOLVO" }).waitFor();
      await advanced
        .getByRole("region", { name: "Search builder", exact: true })
        .getByRole("button", { name: "Remove condition 3", exact: true })
        .click();
      equal(await raw.inputValue(), "make:HONDA OR make:FORD");
      await advanced.getByRole("button", { name: "Search inventory" }).click();
      await page.waitForURL(
        (url) =>
          url.searchParams.get("syntax") === "expression" &&
          url.searchParams.get("q") === "make:HONDA OR make:FORD",
      );
      await page.goBack();
      await page.waitForURL((url) => url.searchParams.get("yards[]") === "Pick-n-Pull, Stockton");

      if (options.isMobile)
        await page.getByRole("button", { name: "Filters", exact: true }).click();
      await page.getByRole("button", { name: "Advanced search", exact: true }).click();
      await advanced.getByRole("button", { name: "VIN search" }).click();
      const vin = advanced.getByLabel("VIN pattern");
      await vin.fill("YV4C*85**********");

      if (options.isMobile)
        ok(await vin.evaluate((element) => parseFloat(getComputedStyle(element).fontSize) >= 16));
      await advanced.getByRole("button", { name: "Search inventory" }).click();
      await page.waitForURL(
        (url) =>
          url.searchParams.get("q") === "YV4C*85**********" && !url.searchParams.has("syntax"),
      );
    }

    await page.getByRole("heading", { name: "No vehicles found" }).waitFor();
    equal(writes, 0);
    deepStrictEqual(errors, []);
    ok(calls.every((search) => !new URLSearchParams(search).has("tier")));

    return {
      viewer,
      paid,
      writes,
      blockedExternal,
      filterReads: attempts,
      searchRequests: calls.length,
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
    for (const viewer of ["guest", "free", "unconfirmed", "lite", "full"] as const) {
      console.log(
        JSON.stringify({ engine: engine.name(), ...(await verify(browser, options, viewer)) }),
      );
    }
  } finally {
    await browser.close();
  }
}
