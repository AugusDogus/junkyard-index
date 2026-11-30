import type { Locator, Page } from "playwright-core";
import type { Walk } from "./harness";

export type Rect = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  height: number;
};

export type ChromeProbe = {
  header: Rect | null;
  headerVisible: boolean;
  toolbar: Rect | null;
  scrollY: number;
  /** The first result card's top, to see whether the page jumped. */
  firstCardTop: number | null;
  /** Points between the header and the sticky search bar where a result card shows through. */
  sliverHits: number;
};

/** Where the sticky header and /search's sticky search bar sit now. */
export function probeChrome(page: Page): Promise<ChromeProbe> {
  return page.evaluate(() => {
    const rect = (element: Element | null) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        top: box.top,
        bottom: box.bottom,
        left: box.left,
        right: box.right,
        height: box.height,
      };
    };
    const header = document.querySelector("body header");
    const style = header ? getComputedStyle(header) : null;
    const toolbar = document.querySelector("main .sticky");
    const headerBox = rect(header);
    const toolbarBox = rect(toolbar);
    let sliverHits = 0;
    if (headerBox && toolbarBox && toolbarBox.top > headerBox.bottom - 0.5) {
      for (
        let y = Math.floor(headerBox.bottom);
        y <= Math.ceil(toolbarBox.top);
        y += 1
      )
        for (const x of [0.25, 0.5, 0.75].map((share) => innerWidth * share)) {
          const hit = document.elementFromPoint(x, y);
          if (hit?.closest("article")) sliverHits += 1;
        }
    }
    return {
      header: headerBox,
      headerVisible:
        !!style &&
        style.visibility === "visible" &&
        style.display !== "none" &&
        Number(style.opacity) > 0.99 &&
        !!headerBox &&
        headerBox.height > 40,
      toolbar: toolbarBox,
      scrollY,
      firstCardTop: rect(document.querySelector("main article"))?.top ?? null,
      sliverHits,
    };
  });
}

/**
 * Checks the header sits at the top of the viewport, fully drawn, and that
 * the search bar (when the page has one) stays tucked right under it.
 */
export function checkHeaderPinned(
  walk: Walk,
  label: string,
  probe: ChromeProbe,
  before?: ChromeProbe,
) {
  const header = probe.header;
  const headerOk = !!header && Math.abs(header.top) <= 1 && probe.headerVisible;
  walk.check(
    `header stays at top ${label}`,
    headerOk,
    header
      ? `header top ${header.top.toFixed(1)}px, height ${header.height.toFixed(1)}px, visible ${probe.headerVisible}`
      : "No header element found.",
    probe,
  );
  if (probe.toolbar && header) {
    const gap = probe.toolbar.top - header.bottom;
    walk.check(
      `search bar tucked under header ${label}`,
      gap <= 0.5 && gap >= -2 && probe.sliverHits === 0,
      `search bar top is ${gap.toFixed(1)}px from the header bottom; ${probe.sliverHits} sampled points show a result card between them`,
      probe,
    );
  }
  if (before && before.firstCardTop !== null && probe.firstCardTop !== null) {
    const jump = probe.firstCardTop - before.firstCardTop;
    walk.check(
      `page does not jump ${label}`,
      // Scroll locks may move scrollY while pinning the page in place; what matters is what the buyer sees.
      Math.abs(jump) <= 2,
      `first result moved ${jump.toFixed(1)}px; scrollY ${before.scrollY} -> ${probe.scrollY}`,
      { before, after: probe },
    );
  }
}

export type HistoryEntry = {
  t: number;
  kind: string;
  url: string;
  length: number;
};

/** The history writes the init script recorded on this document. */
export async function historyLog(page: Page): Promise<HistoryEntry[]> {
  const raw = await page.evaluate(() =>
    JSON.stringify(Reflect.get(window, "__walkHistory") ?? []),
  );
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed)
    ? parsed.filter(
        (entry): entry is HistoryEntry =>
          typeof entry === "object" &&
          entry !== null &&
          "url" in entry &&
          "kind" in entry,
      )
    : [];
}

export async function historyLength(page: Page): Promise<number> {
  return page.evaluate(() => history.length);
}

/** Lets React commit and the browser paint, plus a settle time. */
export async function settle(page: Page, ms = 400) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await page.waitForTimeout(ms);
}

/** Scrolls the window to `y` and waits for sticky layout to settle. */
export async function scrollTo(page: Page, y: number) {
  await page.evaluate(
    (top) => window.scrollTo({ top, behavior: "instant" }),
    y,
  );
  await settle(page, 300);
}

/** The page is not wider than the viewport. */
export async function checkNoSideScroll(walk: Walk, label: string) {
  const widths = await walk.page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  }));
  walk.check(
    `no horizontal page scroll ${label}`,
    widths.scroll <= widths.viewport + 1,
    `document is ${widths.scroll}px wide in a ${widths.viewport}px viewport`,
  );
}

/**
 * iOS Safari zooms the page when a form field under 16px takes focus. Fails
 * on any visible text input, select or textarea with a smaller computed
 * font size. Checkboxes, radios, ranges and buttons never zoom, so they are
 * skipped, as are 1px visually hidden controls such as Radix's native select.
 */
export async function checkFormFontSizes(walk: Walk, label: string) {
  const small = await walk.page.evaluate(() => {
    const noZoom = new Set([
      "hidden",
      "checkbox",
      "radio",
      "range",
      "button",
      "submit",
      "reset",
      "image",
      "file",
      "color",
    ]);
    return [...document.querySelectorAll("input, select, textarea")]
      .filter((element) => {
        if (element instanceof HTMLInputElement && noZoom.has(element.type))
          return false;
        const box = element.getBoundingClientRect();
        return (
          box.width > 2 &&
          box.height > 2 &&
          element.checkVisibility({ visibilityProperty: true })
        );
      })
      .map((element) => ({
        control: `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${element.getAttribute("name") ? `[name=${element.getAttribute("name")}]` : ""}`,
        fontSize: Number.parseFloat(getComputedStyle(element).fontSize),
      }))
      .filter((control) => control.fontSize < 16);
  });
  walk.check(
    `form fields are at least 16px ${label}`,
    small.length === 0,
    small.length === 0
      ? "Every visible input, select and textarea is 16px or larger."
      : `iOS zooms on focus: ${small.map((control) => `${control.control} ${control.fontSize}px`).join(", ")}`,
    small.length === 0 ? undefined : small,
  );
}

/**
 * Taps (phone) or clicks (desktop) the header's empty middle while `overlay`
 * is open and checks it closes, logging which element took the press and
 * whether a click followed. When it stays open, Escape closes it so the walk
 * can go on. Returns whether the press closed it.
 */
export async function checkPressOutsideCloses(
  walk: Walk,
  overlay: Locator,
  label: string,
): Promise<boolean> {
  const { page } = walk;
  const spacer = await page.locator("header .flex-1").first().boundingBox();
  if (!spacer) throw new Error("The header has no empty space to press.");
  const x = spacer.x + spacer.width / 2;
  const y = spacer.y + spacer.height / 2;
  await page.evaluate(() => {
    const events: string[] = [];
    Object.defineProperty(window, "__walkPress", {
      value: events,
      configurable: true,
    });
    for (const type of ["pointerdown", "click"])
      document.addEventListener(
        type,
        (event) =>
          events.push(
            `${type}@${event.target instanceof Element ? event.target.tagName.toLowerCase() : "?"}`,
          ),
        { capture: true },
      );
  });
  const bodyPointerEvents = await page.evaluate(
    () => getComputedStyle(document.body).pointerEvents,
  );
  const phone = walk.device === "phone";
  if (phone) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  // iOS Safari follows a tap with a click on the tapped element (seen on
  // iOS 18.6 and 26.3 Simulators, where these menus close), but Playwright's
  // Linux WebKit sends no click after a touch tap. Send the click Safari
  // would, so the check tests the app and not that emulation gap.
  if (walk.iPhoneWebKit)
    await page.evaluate(
      ({ x, y }) => {
        const seen: unknown = Reflect.get(window, "__walkPress");
        const clicked =
          Array.isArray(seen) &&
          seen.some(
            (event) => typeof event === "string" && event.startsWith("click@"),
          );
        if (clicked) return;
        document
          .elementFromPoint(x, y)
          ?.dispatchEvent(
            new MouseEvent("click", { bubbles: true, clientX: x, clientY: y }),
          );
      },
      { x, y },
    );
  const closed = await overlay.waitFor({ state: "hidden", timeout: 3000 }).then(
    () => true,
    () => false,
  );
  const events = await page.evaluate(() =>
    JSON.stringify(Reflect.get(window, "__walkPress") ?? []),
  );
  await walk.step(
    `${label.toLowerCase().replaceAll(" ", "-")}-after-outside-press`,
  );
  walk.check(
    `${phone ? "tapping" : "clicking"} outside closes ${label}`,
    closed,
    `${closed ? "Closed" : "Still open 3 s"} after a ${phone ? "touch tap" : "click"} at ${Math.round(x)},${Math.round(y)}; body pointer-events ${bodyPointerEvents}; events ${events}`,
  );
  if (!closed) {
    await page.keyboard.press("Escape");
    await overlay.waitFor({ state: "hidden" });
  }
  await settle(page, 400);
  return closed;
}

/** The q parameter of a URL, decoded. */
export function queryOf(url: string): string {
  return new URL(url).searchParams.get("q") ?? "";
}

/** The searchbox on /search. */
export function searchbox(page: Page): Locator {
  return page.locator("main").getByRole("searchbox").first();
}

/** Result card titles, in order. */
export function cardTitles(page: Page): Promise<string[]> {
  return page
    .locator("main article[aria-label]")
    .evaluateAll((cards) =>
      cards.map((card) => card.getAttribute("aria-label") ?? ""),
    );
}

/** Types like a buyer and submits, then waits for the URL and the first results. */
export async function submitSearch(page: Page, text: string) {
  const box = searchbox(page);
  await box.click();
  await box.fill("");
  await page.keyboard.type(text, { delay: 25 });
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    (expected) => new URL(location.href).searchParams.get("q") === expected,
    text,
    { timeout: 15_000 },
  );
  await waitForResults(page);
}

export async function waitForResults(page: Page) {
  await page
    .locator("main article[aria-label]")
    .first()
    .waitFor({ timeout: 15_000 })
    .catch(() => undefined);
  await settle(page, 600);
}

/** Whether every ancestor that clips leaves `pad` px around the element visible. */
export function clipReport(locator: Locator, pad: number) {
  return locator.evaluate((element, padding) => {
    const box = element.getBoundingClientRect();
    const need = {
      top: box.top - padding,
      bottom: box.bottom + padding,
      left: box.left - padding,
      right: box.right + padding,
    };
    const clipped: string[] = [];
    for (
      let node = element.parentElement;
      node && node !== document.body;
      node = node.parentElement
    ) {
      const style = getComputedStyle(node);
      if (
        style.overflowX === "visible" &&
        style.overflowY === "visible" &&
        style.clipPath === "none"
      )
        continue;
      const clip = node.getBoundingClientRect();
      if (
        need.top < clip.top - 0.5 ||
        need.bottom > clip.bottom + 0.5 ||
        need.left < clip.left - 0.5 ||
        need.right > clip.right + 0.5
      )
        clipped.push(
          `${node.tagName.toLowerCase()}.${String(node.className).slice(0, 60)} (overflow ${style.overflowX}/${style.overflowY})`,
        );
    }
    return clipped;
  }, pad);
}

/**
 * Sticky page chrome (the header or /search's search bar) drawn over the
 * ring `gap` px outside the element, sampled along each side.
 */
export function coverReport(locator: Locator, gap: number) {
  return locator.evaluate((element, offset) => {
    const box = element.getBoundingClientRect();
    const points: [string, number, number][] = [];
    for (const share of [0.2, 0.5, 0.8]) {
      points.push(["top", box.left + box.width * share, box.top - offset]);
      points.push([
        "bottom",
        box.left + box.width * share,
        box.bottom + offset,
      ]);
      points.push(["left", box.left - offset, box.top + box.height * share]);
      points.push(["right", box.right + offset, box.top + box.height * share]);
    }
    const covered = new Set<string>();
    for (const [side, x, y] of points) {
      const hit = document.elementFromPoint(x, y);
      const chrome = hit?.closest("body header, main .sticky");
      if (chrome && !chrome.contains(element))
        covered.add(
          `${side} edge covered by the sticky ${chrome.tagName === "HEADER" ? "header" : "search bar"}`,
        );
    }
    return [...covered];
  }, gap);
}
