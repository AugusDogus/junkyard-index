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

  expect((await run("search-Ab12Cd34.js", "one"))._tag).toBe("Success");
  expect((await run("search-Km12Dd34.js", "two"))._tag).toBe("Success");
  expect((await run("search-Ab12Cd34.js", "one"))._tag).toBe("Success");
  expect((await run("search-Ab12Cd34.js", "collision"))._tag).toBe("Failure");
  expect((await run("search.js.map", "source"))._tag).toBe("Failure");
  expect(objects.size).toBe(2);
  expect(dashboardAssetKey("/assets/search-Ab12Cd34.js")).toBe("v1/assets/search-Ab12Cd34.js");
  expect(dashboardAssetKey("/assets/../search-Ab12Cd34.js")).toBeNull();
});
