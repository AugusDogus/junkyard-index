import { expect, test } from "bun:test";
import { z } from "zod";
import { closePage } from "./browser-page";
import {
  open,
  searchCallsDuring,
  phoenixZip,
  pickSort,
  useSearchShell,
} from "./search-shell-page";

useSearchShell();

test("switching into and out of Distance with a saved location sends one search each", async () => {
  const { page } = await open("q=pagination", 1440, 900, {
    storedLocation: phoenixZip,
  });
  try {
    const toDistance = await searchCallsDuring(page, () =>
      pickSort(page, "Distance (Nearest)"),
    );
    expect(toDistance.calls).toBe(1);
    expect(toDistance.requests[0]?.params).toMatchObject({
      aroundLatLng: "33.448, -112.074",
    });
    const toOldest = await searchCallsDuring(page, () =>
      pickSort(page, "Oldest First"),
    );
    expect(toOldest.calls).toBe(1);
    expect(toOldest.requests[0]?.params.aroundLatLng).toBeUndefined();
  } finally {
    await closePage(page);
  }
}, 30_000);

test("saving an approximate location for Distance sends one search", async () => {
  const { page } = await open("q=pagination&fixtureGuest=1");
  try {
    await pickSort(page, "Distance (Nearest)");
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const save = await searchCallsDuring(page, async () => {
      await dialog.getByRole("button", { name: /Save location/ }).click();
      await dialog.waitFor({ state: "detached" });
    });
    expect(save.calls).toBe(1);
    expect(save.requests[0]?.params.aroundLatLngViaIP).toBe(true);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("on a phone the ZIP field sits above the number pad and saves on Enter", async () => {
  const { page } = await open("q=pagination&fixtureGuest=1", 390, 844, {
    touch: true,
  });
  try {
    await pickSort(page, "Distance (Nearest)");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /ZIP Code/ }).click();
    const zip = dialog.getByPlaceholder("e.g. 90210");
    expect(await zip.getAttribute("enterkeyhint")).toBe("done");
    // The iOS number pad covers about the bottom 300px of an 844px screen.
    await page.waitForTimeout(300);
    const box = await dialog.boundingBox();
    if (!box) throw new Error("The location dialog has no box");
    expect(box.y + box.height).toBeLessThanOrEqual(844 - 300);
    await zip.fill("85001");
    const lookup = page.waitForRequest(
      (request) => request.url().includes("user.resolveZipCode"),
      { timeout: 3000 },
    );
    await zip.press("Enter");
    await lookup;
  } finally {
    await closePage(page);
  }
}, 30_000);

test("on a phone held sideways the location dialog fits the screen", async () => {
  // A short screen has no room above the number pad, so the dialog stays
  // centered and Save stays on screen.
  const { page } = await open("q=pagination&fixtureGuest=1", 667, 375, {
    touch: true,
  });
  try {
    await pickSort(page, "Distance (Nearest)");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /ZIP Code/ }).click();
    await page.waitForTimeout(300);
    const box = await dialog.boundingBox();
    if (!box) throw new Error("The location dialog has no box");
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(375);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("keyboard steps on the Year slider search once, for the year they stop on", async () => {
  const { page } = await open("q=volvo&yardTypes=all");
  try {
    await page.getByRole("button", { name: /^Filters/ }).click();
    await page.getByRole("button", { name: "Year", exact: true }).click();
    const latest = page.getByRole("slider").nth(1);
    const startYear = Number(await latest.getAttribute("aria-valuenow"));
    await latest.focus();
    const steps = await searchCallsDuring(
      page,
      async () => {
        for (let step = 0; step < 5; step++)
          await page.keyboard.press("ArrowLeft");
      },
      1200,
    );
    expect(steps.calls).toBe(1);
    expect(new URL(page.url()).searchParams.get("maxYear")).toBe(
      String(startYear - 5),
    );
  } finally {
    await closePage(page);
  }
}, 30_000);

test("a radius chosen before any location is set does not search", async () => {
  const { page } = await open("q=volvo&yardTypes=all");
  try {
    await page.getByRole("button", { name: /^Filters/ }).click();
    const radius = page.getByRole("combobox", { name: "Distance radius" });
    const change = await searchCallsDuring(page, async () => {
      await radius.selectOption("50");
      await radius.selectOption("100");
    });
    expect(change.calls).toBe(0);
    expect(new URL(page.url()).searchParams.get("radius")).toBe("100");
  } finally {
    await closePage(page);
  }
}, 30_000);

test("Clear all with a radius but no location still searches the cleared filters", async () => {
  const { page } = await open("q=volvo&yardTypes=all&minYear=2005&radius=50");
  try {
    const clear = await searchCallsDuring(page, () =>
      page
        .getByRole("button", { name: "Clear all", exact: true })
        .first()
        .click(),
    );
    expect(new URL(page.url()).searchParams.get("radius")).toBeNull();
    expect(clear.calls).toBe(1);
  } finally {
    await closePage(page);
  }
}, 30_000);

for (const { label, width, height } of [
  { label: "phone drawer", width: 390, height: 844 },
  { label: "desktop", width: 1440, height: 900 },
]) {
  test(`Clear all from the ${label} drops years, all yards, window and radius in one entry and one search`, async () => {
    const { page } = await open(
      "q=volvo+240&minYear=1963&maxYear=2000&yardTypes%5B%5D=all&sort=oldest&arrivalWindow%5B%5D=7d&radius=50",
      width,
      height,
      { storedLocation: phoenixZip },
    );
    try {
      const chips = page.getByRole("group", { name: "Active filters" });
      expect(
        await chips.getByRole("button", { name: /^Remove / }).count(),
      ).toBe(4);
      const entries = () => page.evaluate(() => history.length);
      const before = await entries();
      const clear = await searchCallsDuring(page, async () => {
        if (width < 768) {
          await page.getByRole("button", { name: /^Filters/ }).click();
          await page
            .getByRole("dialog", { name: "Filters" })
            .getByRole("button", { name: "Clear all", exact: true })
            .click();
        } else {
          await chips
            .getByRole("button", { name: "Clear all", exact: true })
            .click();
        }
      });
      const params = new URL(page.url()).searchParams;
      expect([...params.keys()].sort()).toEqual(["q", "sort"]);
      expect(params.get("q")).toBe("volvo 240");
      expect(params.get("sort")).toBe("oldest");
      expect((await entries()) - before).toBe(1);
      expect(clear.calls).toBe(1);
      expect(await chips.count()).toBe(0);
    } finally {
      await closePage(page);
    }
  }, 30_000);
}

for (const { label, width, height } of [
  { label: "phone", width: 390, height: 844 },
  { label: "sm", width: 700, height: 900 },
  { label: "desktop", width: 1440, height: 900 },
]) {
  test(`a focused chip's ring clears the sticky toolbar on ${label}, at rest and scrolled`, async () => {
    const { page } = await open(
      "q=pagination&fixtureGuest=1&minYear=1950&maxYear=1995&yardTypes%5B%5D=self_service",
      width,
      height,
    );
    try {
      const toolbar = page.locator("main > div.sticky");
      const chip = page
        .getByRole("group", { name: "Active filters" })
        .getByRole("button", { name: /^Remove / })
        .first();
      // The ring is a 2px outline 2px outside the chip.
      const ringGap = () =>
        Promise.all([toolbar.boundingBox(), chip.boundingBox()]).then(
          ([bar, box]) => {
            if (!bar || !box) throw new Error("toolbar or chip not rendered");
            return {
              top: box.y - 4 - (bar.y + bar.height),
              bottom: height - (box.y + box.height + 4),
            };
          },
        );
      // Tab in from the control before it. Chromium's focus() leaves a chip
      // that is still on screen in place; Tab scrolls it into view.
      const tabToChip = async () => {
        await chip.evaluate(
          (element) =>
            element instanceof HTMLElement &&
            element.focus({ preventScroll: true }),
        );
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        expect(await chip.evaluate((el) => el === document.activeElement)).toBe(
          true,
        );
      };
      await tabToChip();
      expect((await ringGap()).top).toBeGreaterThanOrEqual(0);
      // Scroll the chips under the toolbar, then tab to one again.
      await page.evaluate(() => window.scrollBy(0, 160));
      expect((await ringGap()).top).toBeLessThan(0);
      await tabToChip();
      const scrolled = await ringGap();
      expect(scrolled.top).toBeGreaterThanOrEqual(0);
      expect(scrolled.bottom).toBeGreaterThanOrEqual(0);
    } finally {
      await closePage(page);
    }
  }, 30_000);
}

// A VIN search keeps its VIN in `q` while InstantSearch searches "". Switching
// to or from one must search the new mode only, not flash back to the old one.
for (const [from, to] of [
  ["1FADP3F29FL123456", "civic"],
  ["civic", "1FADP3F29FL123456"],
] as const) {
  test(`submitting ${to} over ${from} never searches the old mode again`, async () => {
    const { page } = await open(`q=${from}`);
    try {
      const box = page.getByRole("searchbox").first();
      await searchCallsDuring(
        page,
        async () => {
          await box.fill(to);
          await box.press("Enter");
        },
        1200,
      );
      const searches = z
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
        .map(({ params }) => ({
          query: params.query ?? "",
          vin: params.filters?.includes("vinPositionTokens") ?? false,
        }));
      const toVin = to !== "civic";
      const isNew = (search: { query: string; vin: boolean }) =>
        toVin === search.vin && search.query === (toVin ? "" : "civic");
      const first = searches.findIndex(isNew);
      expect(first).toBeGreaterThanOrEqual(0);
      expect(searches.slice(first).filter((search) => !isNew(search))).toEqual(
        [],
      );
      expect(new URL(page.url()).searchParams.get("q")).toBe(to);
    } finally {
      await closePage(page);
    }
  }, 30_000);
}
