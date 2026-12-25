import { expect, test } from "bun:test";
import { closePage, createPage } from "./browser-page";
import {
  browser,
  stylesheet,
  requestLog,
  open,
  useSearchShell,
} from "./search-shell-page";

useSearchShell();

test("signed-in pagination survives sort switches and rows do not overlap after resizing", async () => {
  const { page, html } = await open("q=pagination");
  try {
    // Check every painted frame, not one moment: a stale row size shows for
    // only a frame after each page appends, so a single read is a coin flip.
    await page.evaluate(() => {
      const overlaps: string[] = [];
      document.documentElement.dataset.rowOverlaps = "[]";
      const check = () => {
        const boxes = Array.from(
          document.querySelectorAll<HTMLElement>("[data-index]"),
          (row) => ({
            index: row.dataset.index,
            box: row.getBoundingClientRect(),
          }),
        ).sort((a, b) => a.box.top - b.box.top);
        boxes.forEach(({ index, box }, position) => {
          const previous = boxes[position - 1];
          if (previous && box.top < previous.box.bottom - 1) {
            overlaps.push(`row ${index} overlaps row ${previous.index}`);
            document.documentElement.dataset.rowOverlaps =
              JSON.stringify(overlaps);
          }
        });
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
    expect(html).toContain('"hitsPerPage":24');
    expect(html).not.toContain('"objectID":"pagination-71"');
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    await page.evaluate(() =>
      window.scrollTo(0, document.body.scrollHeight - innerHeight),
    );
    await page
      .getByText("Showing 48 of 96 vehicles", { exact: true })
      .waitFor();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.getByRole("combobox", { name: /^Sort vehicles:/ }).click();
    await page
      .getByRole("option", { name: "Oldest First", exact: true })
      .click();
    await page.getByRole("heading", { name: "1900 Pagination Car" }).waitFor();
    await page.getByRole("combobox", { name: /^Sort vehicles:/ }).click();
    await page
      .getByRole("option", { name: "Newest First", exact: true })
      .click();
    await page.getByRole("heading", { name: "1995 Pagination Car" }).waitFor();
    await page
      .getByText("Showing 48 of 96 vehicles", { exact: true })
      .waitFor();
    await page.evaluate(() =>
      window.scrollTo(0, document.body.scrollHeight - innerHeight),
    );
    await page
      .getByText("Showing 72 of 96 vehicles", { exact: true })
      .waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() =>
      window.scrollTo(0, document.body.scrollHeight - innerHeight),
    );
    await page.getByText("96 vehicles", { exact: true }).last().waitFor();
    const overlap = await page.locator("[data-index]").evaluateAll((rows) => {
      const boxes = rows
        .map((row) => row.getBoundingClientRect())
        .sort((a, b) => a.top - b.top);
      return boxes.some(
        (box, index) =>
          index > 0 && box.top < (boxes[index - 1]?.bottom ?? 0) - 1,
      );
    });
    expect(overlap).toBe(false);
    // The monitor's callback for the next frame was queued first, so this read
    // includes the frame painted after the last page appended.
    expect(
      await page.evaluate(
        () =>
          new Promise<string | undefined>((resolve) =>
            requestAnimationFrame(() =>
              resolve(document.documentElement.dataset.rowOverlaps),
            ),
          ),
      ),
    ).toBe("[]");
  } finally {
    await closePage(page);
  }
}, 60_000);

test("a shared distance URL remains selected without opening a dialog", async () => {
  const { page } = await open("q=pagination&sort=distance&fixtureGuest=1");
  try {
    await page.getByRole("button", { name: /^Filters/ }).click();
    await page
      .getByRole("button", { name: "Set location", exact: true })
      .waitFor();
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect(new URL(page.url()).searchParams.get("sort")).toBe("distance");
    await page
      .getByRole("button", { name: "Set location", exact: true })
      .click();
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    expect(new URL(page.url()).searchParams.get("sort")).toBe("distance");
  } finally {
    await closePage(page);
  }
}, 30_000);

test("the toolbar scrolls away on short screens with filters open", async () => {
  const { page } = await open("q=pagination", 844, 390);
  try {
    await page.getByRole("button", { name: /^Filters/ }).click();
    const toolbar = page.locator("main > div.sticky");
    expect(
      await toolbar.evaluate((element) => getComputedStyle(element).position),
    ).toBe("static");
    await page.evaluate(() => window.scrollTo(0, 600));
    const box = await toolbar.boundingBox();
    expect(box?.y).toBeLessThan(0);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("signed-in reload restores once and leaves Sort reachable after returning to the top", async () => {
  const { page } = await open("q=pagination");
  try {
    for (const count of [48, 72]) {
      await page.evaluate(() =>
        window.scrollTo(0, document.body.scrollHeight - innerHeight),
      );
      await page
        .getByText(`Showing ${count} of 96 vehicles`, { exact: true })
        .waitFor();
    }
    await page.evaluate(() => window.scrollTo(0, 6000));
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("h3")).some((element) => {
        const box = element.getBoundingClientRect();
        return box.top >= 0 && box.top < innerHeight;
      }),
    );
    const before = await page.evaluate(() => ({
      y: scrollY,
      vehicle: Array.from(document.querySelectorAll("h3")).find((element) => {
        const box = element.getBoundingClientRect();
        return box.top >= 0 && box.top < innerHeight;
      })?.textContent,
    }));
    expect(before.vehicle).toBeDefined();
    await page.reload();
    await page
      .getByText("Showing 72 of 96 vehicles", { exact: true })
      .waitFor();
    await page.waitForFunction(
      ({ y, vehicle }) =>
        Math.abs(scrollY - y) < 2 &&
        Array.from(document.querySelectorAll("h3")).find((element) => {
          const box = element.getBoundingClientRect();
          return box.top >= 0 && box.top < innerHeight;
        })?.textContent === vehicle,
      before,
    );
    const after = await page.evaluate(
      () =>
        Array.from(document.querySelectorAll("h3")).find((element) => {
          const box = element.getBoundingClientRect();
          return box.top >= 0 && box.top < innerHeight;
        })?.textContent,
    );
    expect(after).toBe(before.vehicle);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.getByRole("combobox", { name: /^Sort vehicles:/ }).click();
    // Reproduce scroll lock changing the content width without a window
    // resize, which would close Radix Select before its options can be checked.
    await page.evaluate(() => {
      document.body.style.width = `${document.body.clientWidth - 15}px`;
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    expect(await page.evaluate(() => scrollY)).toBeLessThan(5);
    const oldest = page.getByRole("option", {
      name: "Oldest First",
      exact: true,
    });
    const box = await oldest.boundingBox();
    expect(box?.y).toBeGreaterThanOrEqual(0);
    await oldest.click();
    await page.getByRole("heading", { name: "1900 Pagination Car" }).waitFor();
  } finally {
    await closePage(page);
  }
}, 45_000);

test("resizing a desktop visitor caps both the new query request and visible mobile results", async () => {
  const { page } = await open("q=pagination&fixtureGuest=1");
  try {
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("searchbox").fill("pagination2");
    await page.getByRole("searchbox").press("Enter");
    await page
      .getByText("Showing 24 of 96 vehicles", { exact: true })
      .waitFor();
    const requests = (await requestLog(page))
      .filter(
        ({ params }) =>
          params.query === "pagination2" && (params.hitsPerPage ?? 0) > 0,
      )
      .map(({ params }) => params.hitsPerPage);
    expect(requests).toEqual([24]);
    expect(
      await page.locator("h3").filter({ hasText: "Pagination Car" }).count(),
    ).toBe(24);
    expect(await page.locator("[inert] a").count()).toBe(0);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("each scroll page sends exactly one Algolia search after SSR, including the hint count", async () => {
  const { page } = await open("q=pagination");
  try {
    for (const count of [48, 72]) {
      await page.evaluate(() => {
        document.documentElement.dataset.searchQueryLog = "[]";
      });
      await page.evaluate(() =>
        window.scrollTo(0, document.body.scrollHeight - innerHeight),
      );
      await page
        .getByText(`Showing ${count} of 96 vehicles`, { exact: true })
        .waitFor();
      const requests = await requestLog(page);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.params).toMatchObject({
        page: count / 24 - 1,
        hitsPerPage: 24,
      });
    }
  } finally {
    await closePage(page);
  }
}, 30_000);

for (const width of [1440, 390]) {
  test(`unknown viewport SSR and hydration keep the 24-record visitor cap at ${width}px`, async () => {
    const { page, html } = await open(
      "q=pagination&fixtureGuest=1",
      width,
      844,
    );
    try {
      expect(html).toContain('"hitsPerPage":24');
      expect(html).not.toContain('"objectID":"pagination-71"');
      await page
        .getByText("Showing 24 of 96 vehicles", { exact: true })
        .waitFor();
      expect(
        (await requestLog(page))
          .filter(({ params }) => (params.hitsPerPage ?? 0) > 0)
          .every(({ params }) => params.hitsPerPage === 24),
      ).toBe(true);
      const serverPage = await createPage(browser, {
        viewport: { width, height: 844 },
        javaScriptEnabled: false,
      });
      try {
        await serverPage.route("https://wsrv.nl/**", (route) => route.abort());
        await serverPage.setContent(
          html.replace("</head>", `<style>${stylesheet}</style></head>`),
          { waitUntil: "domcontentloaded" },
        );
        const serverBox = await serverPage.locator("main").boundingBox();
        const hydratedBox = await page.locator("main").boundingBox();
        expect(serverBox).not.toBeNull();
        expect(hydratedBox).not.toBeNull();
        if (serverBox && hydratedBox)
          expect(Math.abs(serverBox.height - hydratedBox.height)).toBeLessThan(
            1,
          );
      } finally {
        await closePage(serverPage);
      }
    } finally {
      await closePage(page);
    }
  }, 30_000);
}
