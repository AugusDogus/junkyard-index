import { expect, test } from "bun:test";
import { Effect } from "effect";
import { dashboardAssetKey } from "./dashboard-asset.ts";
import { publishDashboardAsset } from "./publish-dashboard-asset.ts";

test("preserves the original bytes on retry, rollback and filename collisions", async () => {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();

  const run = (name: string, value: string) =>
    Effect.runPromiseExit(
      publishDashboardAsset(
        name,
        new TextEncoder().encode(value),
        (key) => Promise.resolve(new Response(objects.get(key))),
        (key, body) => {
          if (objects.has(key)) return Promise.resolve(new Response(null, { status: 412 }));
          objects.set(key, body);

          return Promise.resolve(new Response(null, { status: 200 }));
        },
      ),
    );

  expect((await run("/assets/search-Ab12Cd34.js", "one"))._tag).toBe("Success");
  expect((await run("/assets/search-Km12Dd34.js", "two"))._tag).toBe("Success");
  expect((await run("/assets/search-Ab12Cd34.js", "one"))._tag).toBe("Success");
  expect((await run("/assets/search-Ab12Cd34.js", "collision"))._tag).toBe("Failure");
  expect((await run("/assets/search.js.map", "source"))._tag).toBe("Failure");
  expect((await run("/_astro/RecentVehicles.CfWe_FLS.js", "island"))._tag).toBe("Success");
  expect((await run("/_astro/RecentVehicles.CfWe_FLS.js", "collision"))._tag).toBe("Failure");
  expect(objects.has("v1/_astro/RecentVehicles.CfWe_FLS.js")).toBe(true);
  expect(objects.size).toBe(3);
  expect(dashboardAssetKey("/assets/search-Ab12Cd34.js")).toBe("v1/assets/search-Ab12Cd34.js");
  expect(dashboardAssetKey("/assets/../search-Ab12Cd34.js")).toBeNull();
});

test("limits recovery to flat immutable assets emitted by the two compilers", () => {
  for (const path of [
    "/_astro/public.CeBtUAEK.css",
    "/_astro/IoskeleyMono-Medium.Bpg1BK7d.woff2",
    "/_astro/_...landing_.astro_astro_type_script_index_0_lang.CzQS3APy.js",
    "/_astro/react.-ZIcGxJ0.js",
  ])
    expect(dashboardAssetKey(path)).toBe("v1" + path);

  for (const path of [
    "/_astro/.env.Ab12Cd34.js",
    "/_astro/part.Ab12Cd34.js.map",
    "/_astro/part/child.Ab12Cd34.js",
    "/_astro/part%2Fchild.Ab12Cd34.js",
    "/_astro/part-Ab12Cd34.js",
    "/assets/part.Ab12Cd34.js",
    "/_astro/part.Ab12Cd34.html",
    "/api/part.Ab12Cd34.js",
    "/icon.png",
  ])
    expect(dashboardAssetKey(path)).toBeNull();
});

test("stops after an expired session loses readback and verifies the partial upload on retry", async () => {
  const bytes = new TextEncoder().encode("immutable");
  let stored: Uint8Array<ArrayBuffer> | undefined;

  const run = (expired: boolean) =>
    Effect.runPromiseExit(
      publishDashboardAsset(
        "/assets/search-Ab12Cd34.js",
        bytes,
        () => Promise.resolve(expired ? new Response(null, { status: 403 }) : new Response(stored)),
        (_key, body) => {
          if (stored) return Promise.resolve(new Response(null, { status: 412 }));
          stored = body;

          return Promise.resolve(new Response(null, { status: 200 }));
        },
      ),
    );

  expect((await run(true))._tag).toBe("Failure");
  expect(stored).toEqual(bytes);
  expect((await run(false))._tag).toBe("Success");
});
