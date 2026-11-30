import { expect, test } from "bun:test";
import { Effect } from "effect";
import { createArioClient } from "./autorecycler-ario-client";
import {
  ARIO_CUSTOMER_YARDS,
  arioLocationCode,
} from "./autorecycler-ario-yards";
import { fetchAutorecyclerYardWebsites } from "./autorecycler-website";
import {
  CrawlTraffic,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";
import {
  decodeHollanderstoresBatch,
  fetchHollanderstoresPage,
} from "./hollanderstores-client";
import { HOLLANDERSTORES_YARDS } from "./hollanderstores-yard-metadata";
import { fetchTapStores, searchTapInventory } from "./tap-inventory-client";
import { TEARAPART_SITE_CONFIG } from "./tap-sites";
import {
  fetchUpullRPartsVehicles,
  fetchUpullRPartsMakes,
} from "./upullrparts-client";
import { loadUpullRPartsImages } from "./upullrparts-images";
import { readUrgiisPage } from "./urgiis-client";
import { URGIIS_TENANTS } from "./urgiis-configuration";

async function observed(
  response: (url: URL, init: RequestInit | undefined) => Response,
  work: () => Promise<void>,
) {
  const original = globalThis.fetch;
  const yards: (string | undefined)[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      yards.push(crawlYardForOrigin(url.origin));
      return response(url, init);
    },
    { preconnect: original.preconnect },
  );
  try {
    await crawlTraffic.run(new CrawlTraffic(), work);
    return yards;
  } finally {
    globalThis.fetch = original;
  }
}

test("URG single-yard tenants and Hollander store pages use their publishing codes", async () => {
  const first = URGIIS_TENANTS[0];
  if (!first) throw new Error("Expected a qualified URG tenant");
  const tenant = { ...first, pacingMs: 0 };
  const vin = "1HGCM82633A004352";
  const yard = HOLLANDERSTORES_YARDS[0];
  const records = await observed(
    (url) => {
      if (url.hostname === "vpic.nhtsa.dot.gov")
        return Response.json({
          Count: 1,
          Results: [{ VIN: vin, Make: "Honda", ErrorCode: "0" }],
        });
      if (url.hostname === new URL(yard.websiteUrl).hostname)
        return new Response("<html>store</html>", {
          headers: { "content-type": "text/html" },
        });
      return new Response("", { status: 403 });
    },
    async () => {
      await Effect.runPromise(fetchHollanderstoresPage(yard, (r) => r));
      await Effect.runPromise(decodeHollanderstoresBatch([vin], (r) => r));
      const url = tenant.origin + tenant.ownerPath;
      await Effect.runPromise(Effect.either(readUrgiisPage(url, tenant)));
      await Effect.runPromise(
        Effect.either(
          readUrgiisPage(url, {
            ...tenant,
            attribution: {
              kind: "seller",
              additionalYards: [{ ...tenant.yard, code: "second-yard" }],
              sellerYards: {},
              minimumByYard: {},
            },
          }),
        ),
      );
    },
  );
  expect(records).toEqual([yard.code, undefined, tenant.yard.code, undefined]);
});

test("U Pull R Parts counts Toledo alone and preserves one request for stocks shared by two yards", async () => {
  const records = await observed(
    (_url, init) => {
      const action = new URLSearchParams(
        typeof init?.body === "string" ? init.body : "",
      ).get("apiAction");
      if (action === "getMakes") return Response.json(["Ford"]);
      if (action === "getVehicleImages")
        return Response.json({ success: 1, images: [] });
      return Response.json([]);
    },
    async () => {
      await Effect.runPromise(fetchUpullRPartsMakes((r) => r));
      for (const site of ["1", "3"])
        await Effect.runPromise(
          fetchUpullRPartsVehicles(
            { site, beginDate: "", endDate: "" },
            "fixture",
          ),
        );
      await Effect.runPromise(
        loadUpullRPartsImages([
          { stockNumber: "one", locationCode: "UPRRP-1" },
          { stockNumber: "shared", locationCode: "UPRRP-1" },
          { stockNumber: "shared", locationCode: "UPRRP-2" },
        ]),
      );
    },
  );
  expect(records).toEqual([
    undefined,
    undefined,
    "UPRRP-3",
    "UPRRP-1",
    undefined,
  ]);
});

test("Tear-A-Part search reports its configured store while its bootstrap and directory stay shared", async () => {
  const config = TEARAPART_SITE_CONFIG;
  const html = await Bun.file(
    new URL("./fixtures/tap-tearapart-inventory.html", import.meta.url),
  ).text();
  const records = await observed(
    (url) => {
      if (url.href === config.inventoryPageUrl) return new Response(html);
      return new Response("", { status: 404 });
    },
    async () => {
      await Effect.runPromise(Effect.either(fetchTapStores(config)));
      for (const store of ["SALT LAKE CITY", "OGDEN", "Any"]) {
        await Effect.runPromise(
          Effect.either(
            searchTapInventory({ config, store, make: "Any", model: "Any" }),
          ),
        );
      }
    },
  );
  expect(records).toEqual([
    undefined,
    undefined,
    undefined,
    "SALT LAKE CITY",
    undefined,
    "OGDEN",
    undefined,
    undefined,
  ]);
});

test("AutoRecycler labels independently qualified single-yard Ario windows and single-organization metadata", async () => {
  const first = ARIO_CUSTOMER_YARDS[0];
  const second = ARIO_CUSTOMER_YARDS[1];
  const firstCode = arioLocationCode(first);
  const records = await observed(
    () => new Response("{}"),
    async () => {
      for (const slugs of [
        [first.slug],
        [first.slug, second.slug],
        ["unknown"],
      ]) {
        await createArioClient({ key: "fixture" }).pages(slugs, 0);
      }
      for (const codes of [
        [firstCode],
        [firstCode, arioLocationCode(second)],
      ]) {
        await expect(fetchAutorecyclerYardWebsites(codes)).rejects.toThrow();
      }
    },
  );
  expect(records).toEqual([
    firstCode,
    undefined,
    undefined,
    firstCode,
    undefined,
  ]);
});
