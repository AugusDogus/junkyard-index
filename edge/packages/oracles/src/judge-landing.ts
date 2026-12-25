import { join } from "node:path";
import { deepStrictEqual, equal } from "node:assert/strict";
import { Effect } from "effect";
import { chromium, webkit, type Browser } from "playwright-core";
import { readProductionBodies } from "./public-archive.ts";
import { CaptureFailed } from "./private-capture.ts";
import { checkLandingInteractions } from "./landing-interactions.ts";
import { builtLandingInventory, recordedLandingInventory } from "./landing-inventory.ts";
import { landingDocument } from "./landing-document.ts";

async function replay(
  browser: Browser,
  viewport: { width: number; height: number },
  path: string,
  body: string,
) {
  const page = await browser.newPage({ viewport, serviceWorkers: "block" });

  try {
    const url = new URL(path, "http://recorded.test").href;
    await page.route("**/*", (route) =>
      route.request().url() === url && route.request().resourceType() === "document"
        ? route.fulfill({ contentType: "text/html", body })
        : route.abort(),
    );
    await page.goto(url, { waitUntil: "load" });

    return await landingDocument(page);
  } finally {
    await page.close();
  }
}

const [archive, dist] = process.argv.slice(2);

if (!archive || !dist)
  throw new CaptureFailed({
    message: "Pass the production archive and the verified Astro build directory.",
  });

const records = await Effect.runPromise(readProductionBodies(archive, ["/", "/map"]));

for (const [engine, viewport] of [
  [chromium, { width: 1280, height: 900 }],
  [webkit, { width: 390, height: 844 }],
] as const) {
  const browser = await engine.launch();

  try {
    for (const { path, body } of records) {
      const candidate: string = await Bun.file(join(dist, path, "index.html")).text();
      const inventory = recordedLandingInventory(body, path === "/");
      deepStrictEqual(
        await builtLandingInventory(candidate, path === "/", (file) =>
          Bun.file(join(dist, file)).text(),
        ),
        inventory,
        path + " island inventory differs from production.",
      );
      const expected = await replay(browser, viewport, path, body);
      const actual = await replay(browser, viewport, path, candidate);
      // Astro renders the guest sign-in link up front. The archived header adds it
      // after session hydration. Naming the field lets the native GET form work.
      const { guestLink, searchName, ...document } = actual;
      const { guestLink: archivedSignIn, searchName: archivedName, ...recorded } = expected;
      const signIn = ["/auth/sign-in?returnTo=" + encodeURIComponent(path)];

      if (archivedSignIn.length) deepStrictEqual(archivedSignIn, signIn);
      deepStrictEqual(guestLink, signIn);

      if (archivedName !== null) equal(archivedName, "q");
      equal(searchName, path === "/" ? "q" : null);
      deepStrictEqual(document, recorded, engine.name() + " " + path + " differs from production.");
      console.log(
        JSON.stringify({
          engine: engine.name(),
          path,
          archivedLinks: recorded.links.length + archivedSignIn.length,
          headings: recorded.headings.length,
          buttons: recorded.buttons.length,
          arrivals: recorded.arrivals.length,
          yards: inventory.yards.length,
          vehicles: inventory.yards.reduce((sum, yard) => sum + yard.vehicleCount, 0),
          unexplainedDifferences: 0,
        }),
      );

      if (path === "/map") {
        const interactions = await checkLandingInteractions(
          browser,
          dist,
          engine === webkit,
          inventory.yards,
        );

        console.log(JSON.stringify({ engine: engine.name(), interactions }));
      }
    }
  } finally {
    await browser.close();
  }
}
