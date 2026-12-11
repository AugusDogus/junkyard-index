import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { astroRolloutFixture } from "./astro-rollout-fixture.ts";
import { contentType } from "./dashboard-rollout-fixture.ts";

const [oldSite, newSite, oldReader, newReader] = process.argv.slice(2).map((dir) => resolve(dir));

if (!oldSite || !newSite || !oldReader || !newReader)
  throw new Error(
    "Pass the old and new assembled site directories, then each version's fallback-enabled cloud build directory.",
  );

const key = randomBytes(32).toString("hex");
const origin = "https://rollout.test";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const { mf, oldFiles, newFiles } = await astroRolloutFixture(
  oldSite,
  newSite,
  oldReader,
  newReader,
  key,
);

const browser = await chromium.launch();

try {
  const archive = await mf.getR2Bucket("DashboardAssets", "old");
  const published = new Map<string, string>();

  for (const [path, bytes] of [...oldFiles, ...newFiles]) {
    if (!path.startsWith("/_astro/")) continue;
    const sha = digest(bytes);

    if (published.has(path)) assert.equal(published.get(path), sha, path);
    else {
      await archive.put("v1" + path, bytes, { onlyIf: { etagDoesNotMatch: "*" } });
      published.set(path, sha);
    }
  }

  const excluded = [
    "/api/hidden.Ab12Cd34.js",
    "/_astro/nested/hidden.Ab12Cd34.js",
    "/_astro/secret.Ab12Cd34.js.map",
    "/_astro/nested%2Fhidden.Ab12Cd34.js",
  ];

  for (const path of [...excluded, "/icon.png", "/apple-icon.png"])
    await archive.put("v1" + path, "private sentinel");

  for (const [doc, asset, source, native] of [
    ["new", "old", newFiles, oldFiles],
    ["old", "new", oldFiles, newFiles],
  ] as const) {
    const documentWorker = await mf.getWorker(doc);
    const reader = await mf.getWorker(asset);

    const fetchFrom = (worker: typeof reader, path: string, method = "GET") =>
      worker.fetch(origin + path, {
        method,
        headers: { authorization: "Bearer " + key },
        redirect: "manual",
      });

    const foreign = [...source.keys()].find(
      (path) => path.startsWith("/_astro/") && !native.has(path),
    );

    assert.ok(foreign, "Distinct Astro builds are required in each direction.");
    assert.equal((await reader.fetch(origin + foreign)).status, 401);
    assert.equal((await fetchFrom(reader, foreign, "POST")).status, 405);

    for (const path of [...excluded, "/_astro/unused.Ab12Cd34.js"])
      assert.equal((await fetchFrom(reader, path)).status, 404, path);

    for (const [path, bytes] of source) {
      if (!path.startsWith("/_astro/") && !path.endsWith(".png")) continue;
      const expected = path.endsWith(".png") ? native.get(path) : bytes;
      assert.ok(expected);
      const get = await fetchFrom(reader, path);
      assert.equal(get.status, 200, path);
      assert.equal(digest(Buffer.from(await get.arrayBuffer())), digest(expected), path);
      const head = await fetchFrom(reader, path, "HEAD");
      assert.equal(head.status, 200, path);
      assert.equal(
        head.headers.get("content-type"),
        path.endsWith(".png") ? "image/png" : contentType(path),
        path,
      );
      assert.equal(Number(head.headers.get("content-length")), expected.byteLength, path);
      assert.equal((await head.arrayBuffer()).byteLength, 0);
    }

    for (const path of ["/chains", "/"]) {
      const page = await browser.newPage({
        serviceWorkers: "block",
        reducedMotion: "no-preference",
      });

      const faults: string[] = [];
      const foreignReads = new Set<string>();

      try {
        page.on("pageerror", (error) => faults.push(error.message));
        await page.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());

          if (url.origin !== origin || req.method() !== "GET") return route.abort();

          const res = await fetchFrom(
            req.isNavigationRequest() ? documentWorker : reader,
            url.pathname + url.search,
          );

          const body = Buffer.from(await res.arrayBuffer());

          if (url.pathname.startsWith("/_astro/")) {
            const expected = source.get(url.pathname);

            if (!expected || res.status !== 200 || digest(body) !== digest(expected))
              faults.push(url.pathname);

            if (!native.has(url.pathname)) foreignReads.add(url.pathname);
          }

          return route.fulfill({
            status: res.status,
            body,
            headers: Object.fromEntries(res.headers),
          });
        });
        const nav = await page.goto(origin + path);
        assert.ok(nav);
        assert.equal(nav.status(), 200);
        const html = source.get(path === "/" ? "/index.html" : "/chains/index.html");
        assert.ok(html);
        assert.equal(digest(await nav.body()), digest(html));

        if (path === "/") {
          await page.locator("#recent-vehicles-title").scrollIntoViewIfNeeded();
          const pause = page.getByRole("button", { name: "Pause recent vehicles" });
          await page
            .locator('astro-island[component-url*="RecentVehicles"]:not([ssr])')
            .waitFor({ state: "attached", timeout: 10000 });
          await pause.click({ timeout: 5000 });
          const play = page.getByRole("button", { name: "Play recent vehicles" });
          assert.equal(await play.getAttribute("aria-pressed", { timeout: 5000 }), "true");
          await play.click();
          assert.equal(await pause.getAttribute("aria-pressed"), "false");
        }

        const loaded = await page.evaluate(async () => {
          await document.fonts.ready;

          return [...document.fonts].filter(
            (font) => font.status === "loaded" && font.family.includes("Ioskeley"),
          ).length;
        });

        assert.equal(loaded, 2);
        assert.deepEqual(faults, []);
        assert.ok(foreignReads.size > 0, "Expected the browser to request a foreign content hash.");
        console.log(
          doc,
          "document",
          asset,
          "reader",
          path,
          foreignReads.size,
          "foreign asset URLs verified, both fonts loaded",
        );
      } finally {
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
  await mf.dispose();
}
