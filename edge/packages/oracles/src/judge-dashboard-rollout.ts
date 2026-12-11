import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";
import { rolloutFixture, contentType, type ClientAssets } from "./dashboard-rollout-fixture.ts";
import { chromium } from "playwright-core";

const [oldCloud, newCloud, oldBridge, newBridge] = process.argv.slice(2).map((dir) => resolve(dir));

if (!oldCloud || !newCloud || !oldBridge || !newBridge) {
  throw new Error(
    "Pass the old and new cloud builds, followed by the fallback-enabled builds of those two releases.",
  );
}

const oracle = randomBytes(32).toString("hex");
const host = "https://rollout.test";

const browserAgent =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const { mf, oldAssets, newAssets } = await rolloutFixture(
  oldCloud,
  newCloud,
  oldBridge,
  newBridge,
  oracle,
);

const browser = await chromium.launch();

try {
  const archive = await mf.getR2Bucket("DashboardAssets", "forward");
  const expected = new Map<string, string>();

  for (const [key, bytes] of [...oldAssets, ...newAssets]) {
    const digest = sha(bytes);

    if (expected.has(key)) assert.equal(expected.get(key), digest);
    else {
      await archive.put("v1/assets/" + key, bytes, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: contentType(key) },
      });
      expected.set(key, digest);
    }
  }

  function entryOf(assets: ClientAssets, other: ClientAssets) {
    const name = [...assets.keys()].find(
      (file) => file.startsWith("index-") && file.endsWith(".js") && !other.has(file),
    );

    assert.ok(name, "Two distinct Dashboard client builds are required");

    return "/assets/" + name;
  }

  const latest = entryOf(newAssets, oldAssets),
    original = entryOf(oldAssets, newAssets);

  for (const [name, missing] of [
    ["before-forward", latest],
    ["before-rollback", original],
    ["forward", latest],
    ["rollback", original],
  ] as const) {
    const worker = await mf.getWorker(name);

    const authorized = (path: string, method = "GET") =>
      worker.fetch(host + path, {
        method,
        headers: { authorization: "Bearer " + oracle, "user-agent": browserAgent },
        redirect: "manual",
      });

    assert.equal((await worker.fetch(host + missing)).status, 401);
    const fetched = await authorized(missing);
    assert.ok(
      (await (await authorized("/search?q=audi")).text()).includes(missing),
      "Rendered HTML must reference the foreign release entry",
    );

    if (name.startsWith("before-")) {
      assert.equal(fetched.status, 404);
      console.log(name, "missing immutable Dashboard entry", missing);
      continue;
    }

    assert.equal(fetched.status, 200);
    assert.equal(sha(Buffer.from(await fetched.arrayBuffer())), expected.get(basename(missing)));
    const head = await authorized(missing, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(
      Number(head.headers.get("content-length")),
      (name === "forward" ? newAssets : oldAssets).get(basename(missing))?.length,
    );
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal((await authorized("/assets/unused-DeadBeef.js")).status, 404);
    const page = await browser.newPage({ serviceWorkers: "block", userAgent: browserAgent });
    const assets = new Set<string>();
    const errors: string[] = [];
    let searches = 0;

    try {
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", async (route) => {
        const request = route.request(),
          url = new URL(request.url());

        if (url.origin !== host || request.method() !== "GET") return route.abort();
        const response = await authorized(url.pathname + url.search);
        const body = Buffer.from(await response.arrayBuffer());

        if (url.pathname.startsWith("/assets/")) {
          assert.equal(response.status, 200, url.pathname);
          assert.equal(sha(body), expected.get(basename(url.pathname)));
          assets.add(basename(url.pathname));
        }

        if (url.pathname === "/api/dashboard/search") searches++;

        return route.fulfill({
          body,
          status: response.status,
          headers: Object.fromEntries(response.headers),
        });
      });
      assert.equal((await page.goto(host + "/search?q=audi"))?.status(), 200);
      await page.getByRole("heading", { name: "No vehicles found" }).waitFor({ timeout: 10000 });
      assert.equal(searches, 1);
      assert.deepEqual(errors, []);
      const foreign = name === "forward" ? oldAssets : newAssets;
      assert([...assets].some((key) => !foreign.has(key)));
      console.log(
        name,
        assets.size,
        "digest-verified assets; hydrated search and empty result confirmed",
      );
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
  await mf.dispose();
}
