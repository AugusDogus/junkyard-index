import { isDeepStrictEqual } from "node:util";
import type { Browser, Locator, Page } from "playwright-core";
import { load } from "cheerio";
import { readSearchShell } from "./search-shell.ts";
import { CaptureFailed } from "./private-capture.ts";

function check(field: string, same: boolean) {
  if (!same) throw new CaptureFailed({ message: `Search browser differs in ${field}.` });
}

async function accessibleLinks(nav: Locator) {
  return nav
    .getByRole("link")
    .evaluateAll((nodes) =>
      nodes.map((node) => [
        node.getAttribute("aria-label") ?? node.textContent?.trim(),
        node.getAttribute("href"),
      ]),
    );
}

export async function compareAccessibleShell(page: Page, body: string) {
  const shell = readSearchShell(load(body));
  check("recorded title", (await page.title()) === shell.title);

  const headings = await page
    .getByRole("heading")
    .evaluateAll((nodes) =>
      nodes.map((node) => [node.tagName.toLowerCase(), node.textContent?.trim()]),
    );

  check(
    "recorded accessible headings",
    headings.length > 0 && isDeepStrictEqual(headings, shell.headings),
  );

  let links = 0;

  for (const section of shell.regions) {
    const region = page.getByRole("region", { name: section.name, exact: true });
    check("recorded named region", (await region.count()) === 1);

    for (const group of section.navigation) {
      const nav = region.getByRole("navigation", { name: group.name, exact: true });
      const found = await accessibleLinks(nav);
      check("recorded browse links", isDeepStrictEqual(found, group.links));
      links += found.length;
    }
  }

  const start = page.getByRole("button", { name: "Start search", exact: true });
  // The archived React stream reveals its suspense segment on an animation frame.
  await start.waitFor({ state: "visible", timeout: 5000 });
  check(
    "recorded activation button",
    (await start.count()) === 1 && (await start.isVisible()) && (await start.isEnabled()),
  );
  check("recorded browse links present", links > 0);

  return {
    headings: headings.length,
    browseLinks: links,
    enabledStartButtons: 1,
  };
}

export async function verifyRecordedShell(
  browser: Browser,
  viewport: { width: number; height: number },
  path: string,
  body: string,
) {
  const page = await browser.newPage({ viewport, serviceWorkers: "block" });

  try {
    const url = new URL(path, "http://recorded.test").href;

    // Replay inline streaming scripts so React moves suspense contents out of hidden containers.
    // No production bundle, fonts, analytics, database or image requests are sent.
    await page.route("**/*", (route) =>
      route.request().url() === url && route.request().resourceType() === "document"
        ? route.fulfill({ contentType: "text/html; charset=utf-8", body })
        : route.abort(),
    );
    await page.goto(url, { waitUntil: "load" });

    return { path, width: viewport.width, ...(await compareAccessibleShell(page, body)) };
  } finally {
    await page.close();
  }
}
