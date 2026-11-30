import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  CrawlTraffic,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";
import { DonorPhotoStore } from "./donor-photo-store";
import { fetchFenixPage } from "./fenix-client";
import { FENIX_INVENTORY_URL } from "./fenix-yard-metadata";
import {
  loadIPullUPullDirectory,
  loadIPullUPullYards,
} from "./ipullupull-yard-metadata";
import { fetchMidwayCatalog, fetchMidwayHome } from "./midway-client";
import { fetchNvpapPage, fetchNvpapYards } from "./nvpap-client";
import { fetchPickersOwner, fetchPickersSearch } from "./pickers-client";
import { PICKERS_SITES } from "./pickers-yard-metadata";
import { fetchPullsavewaPage } from "./pullsavewa-client";
import { PULLSAVEWA_YARDS } from "./pullsavewa-yard-metadata";
import { fetchRtpContext, fetchRtpPage } from "./rtp-client";
import { fetchUpullitwaPage } from "./upullitwa-client";
import { fetchUtpapMake, preserveUtpapPhoto } from "./utpap-client";
import {
  fetchWrenchApartLocations,
  fetchWrenchApartVehicles,
} from "./wrenchapart-client";

const gate = <A, E, R>(work: Effect.Effect<A, E, R>) => work;

test("records each store-specific HTTP demand and keeps shared directory requests host-only", async () => {
  const original = globalThis.fetch;
  const observed: (string | undefined)[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      observed.push(crawlYardForOrigin(url.origin));
      return new Response(null, { status: 404 });
    },
    { preconnect: original.preconnect },
  );
  const check = async <A, E>(request: Effect.Effect<A, E>, yard?: string) => {
    observed.length = 0;
    await Effect.runPromise(Effect.either(request));
    expect(observed).toEqual([yard]);
  };
  try {
    await crawlTraffic.run(new CrawlTraffic(), async () => {
      await check(
        fetchFenixPage(FENIX_INVENTORY_URL, "moultrie", "ASC", 1, gate),
        "moultrie",
      );
      await check(fetchMidwayCatalog("OO95", gate), "OO95");
      await check(fetchMidwayHome(gate));
      await check(fetchNvpapPage("1075", 2015, gate), "1075");
      await check(fetchNvpapYards(gate));
      const site = PICKERS_SITES["pickers-longview"];
      await check(fetchPickersOwner(gate, site), site.yard.code);
      await check(
        fetchPickersSearch({ make: "FORD", model: "FOCUS" }, gate, site),
        site.yard.code,
      );
      const yard = PULLSAVEWA_YARDS[1];
      await check(
        fetchPullsavewaPage(yard, yard.inventoryUrl, gate),
        yard.code,
      );
      await check(fetchRtpContext("595", gate), "595");
      await check(fetchRtpPage("1189", 0, "fixture", gate), "1189");
      await check(fetchUpullitwaPage("ANY", 1, gate));
      await check(fetchUpullitwaPage("JJ65", 1, gate), "JJ65");
      await check(fetchUtpapMake("1065", "FORD", gate), "1065");
      await check(
        preserveUtpapPhoto(
          "1064",
          "https://utpap.com/Ogden-inventory-photos/A123456.jpeg",
          DonorPhotoStore.memory(),
          gate,
        ),
        "1064",
      );
      await check(fetchWrenchApartLocations(gate));
      await check(fetchWrenchApartVehicles(7, gate), "7");
      await check(loadIPullUPullDirectory(gate));
      await check(
        loadIPullUPullYards(
          new Set(["FRESNO"]),
          new Map([
            ["FRESNO", new URL("https://ipullupull.com/locations/fresno-ca/")],
          ]),
          gate,
        ),
        "IPULLUPULL-FRESNO-CA",
      );
    });
  } finally {
    globalThis.fetch = original;
  }
});
