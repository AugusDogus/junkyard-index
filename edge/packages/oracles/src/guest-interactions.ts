import type { Page } from "playwright-core";
import { CaptureFailed } from "./private-capture.ts";

export async function verifyGuestInteractions(
  page: Page,
  origin: string,
  requestCount: () => number,
) {
  const searchbox = page.getByRole("searchbox");
  const initialLength = await page.evaluate(() => history.length);
  await searchbox.fill("audi");
  await page.waitForURL((url) => url.searchParams.get("q") === "audi");

  if ((await page.evaluate(() => history.length)) !== initialLength)
    throw new CaptureFailed({ message: "Debounced typing added an extra search history entry." });
  const debouncedRequests = requestCount();
  await searchbox.press("Enter");
  await page.waitForFunction((length) => history.length === length + 1, initialLength, {
    timeout: 5000,
  });
  await page.waitForTimeout(400);

  if (requestCount() !== debouncedRequests)
    throw new CaptureFailed({
      message: "Submitting an already searched query repeated the request.",
    });
  await page.goBack();
  await page.waitForURL((url) => url.pathname === "/search" && !url.searchParams.has("q"));
  await page.waitForFunction(() => {
    const field = document.querySelector("input[type=search]");

    return field instanceof HTMLInputElement && field.value === "";
  });
  await page.getByRole("article").nth(23).waitFor();
  await page.goForward();
  await page.waitForURL((url) => url.searchParams.get("q") === "audi");

  await page.waitForFunction(() => {
    const field = document.querySelector("input[type=search]");

    return field instanceof HTMLInputElement && field.value === "audi";
  });

  // Start from a shared link: clearing should perform a new search, including when an inactive radius is present.
  const path = "/search?q=audi&sort=oldest&minYear=2005&yardTypes%5B%5D=all&arrivalWindow%5B%5D=7d";
  await page.goto(new URL(path, origin).href, { waitUntil: "networkidle" });
  await page.getByRole("article").first().waitFor();
  await page.getByRole("button", { name: /^Filters/u }).click();
  const initialRequests = requestCount();
  const radius = page.getByRole("combobox", { name: "Distance radius" });
  await radius.click();
  await page.getByRole("option", { name: "Within 50 mi" }).click();
  await page.waitForURL((url) => url.searchParams.get("radius") === "50");
  await radius.click();
  await page.getByRole("option", { name: "Within 100 mi" }).click();
  await page.waitForURL((url) => url.searchParams.get("radius") === "100");
  await page.waitForTimeout(1000);

  if (requestCount() !== initialRequests)
    throw new CaptureFailed({ message: "Changing the radius without a location issued a search." });
  const withFilters = await page.evaluate(() => history.length);

  const dialog = page.getByRole("dialog", { name: "Filters" });

  const clearControls = (await dialog.isVisible())
    ? dialog
    : page.getByRole("group", { name: "Active filters" });

  await clearControls.getByRole("button", { name: "Clear all", exact: true }).click();
  await page.waitForURL(
    (url) =>
      url.searchParams.size === 2 &&
      url.searchParams.get("q") === "audi" &&
      url.searchParams.get("sort") === "oldest",
  );
  await page.waitForTimeout(1000);

  if (
    (await page.evaluate(() => history.length)) !== withFilters + 1 ||
    requestCount() !== initialRequests + 1
  )
    throw new CaptureFailed({
      message:
        "Clearing filters must add one history entry and search once for the unchanged query and sort.",
    });

  await page.goto(new URL("/search?advanced=1", origin).href, { waitUntil: "networkidle" });

  const upgrade = page.getByRole("dialog", {
    name: "Unlock Advanced search & all filters",
    exact: true,
  });

  await upgrade.waitFor({ timeout: 5000 });
  const compare = upgrade.getByRole("link", { name: "Compare all plans", exact: true });

  if (
    !(await compare.isVisible()) ||
    (await compare.getAttribute("href")) !== "/pricing" ||
    new URL(page.url()).searchParams.has("advanced")
  )
    throw new CaptureFailed({
      message:
        "The shared advanced search URL must open the plan comparison dialog and consume its one-shot parameter.",
    });

  return {
    advancedUpgradeDialogs: 1,
    submittedHistoryEntries: 1,
    backForwardRestores: 2,
    radiusSearches: 0,
    clearSearches: 1,
  };
}
