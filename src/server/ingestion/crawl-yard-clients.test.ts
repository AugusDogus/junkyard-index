import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readByotPage } from "./byot-client";
import { BYOT_ARRIVALS_URL, byotSearchUrl } from "./byot-directory";
import {
  CrawlTraffic,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";
import { fetchPontiacControls } from "./pontiac-client";
import {
  fetchPullapartLocations,
  fetchPullapartMakesOnYard,
  fetchPullapartVehicleExtendedInfo,
  fetchPullapartVehicleImage,
  fetchZipGeo,
  searchPullapartVehicles,
} from "./pullapart-client";
import { fetchWeberbrothersPage } from "./weberbrothers-client";
import { WEBERBROTHERS_CATALOG } from "./weberbrothers-yard-metadata";

test("inventory requests name their publishing yard, shared discovery and ZIP lookups stay host-only", async () => {
  const original = globalThis.fetch;
  const yards: (string | undefined)[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      yards.push(crawlYardForOrigin(url.origin));
      // End every call after its first attempt so its actual fetch is observable.
      return new Response(null, { status: 404 });
    },
    { preconnect: original.preconnect },
  );
  try {
    await crawlTraffic.run(new CrawlTraffic(), async () => {
      await Effect.runPromise(
        Effect.either(readByotPage(BYOT_ARRIVALS_URL, "1123", (r) => r)),
      );
      await Effect.runPromise(
        Effect.either(readByotPage(byotSearchUrl("1183", 0), "1183", (r) => r)),
      );
      await Effect.runPromise(Effect.either(fetchPullapartMakesOnYard(3)));
      await Effect.runPromise(
        Effect.either(searchPullapartVehicles({ locationId: 12, makeId: 5 })),
      );
      await Effect.runPromise(
        fetchPullapartVehicleExtendedInfo({
          locationId: 3,
          ticketId: 1,
          lineId: 2,
        }),
      );
      await Effect.runPromise(
        fetchPullapartVehicleImage({ locationId: 12, ticketId: 7, lineId: 3 }),
      );
      await Effect.runPromise(Effect.either(fetchPullapartLocations()));
      await Effect.runPromise(Effect.either(fetchZipGeo("30301")));
      await Effect.runPromise(Effect.either(fetchPontiacControls((r) => r)));
      await Effect.runPromise(
        Effect.either(fetchWeberbrothersPage(WEBERBROTHERS_CATALOG, (r) => r)),
      );
    });
  } finally {
    globalThis.fetch = original;
  }
  expect(yards).toEqual([
    "1123",
    "1183",
    "3",
    "12",
    "3",
    "12",
    undefined,
    undefined,
    "105",
    "annville",
  ]);
});
