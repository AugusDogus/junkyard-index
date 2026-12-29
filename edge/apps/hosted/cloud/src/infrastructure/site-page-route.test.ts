import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { readDirectorySitemap } from "../directory-sitemap.ts";
import { readLegacyInventory } from "../legacy-inventory.ts";
import { SiteSnapshotFormat } from "../site-snapshots/format.ts";
import { refreshSite } from "../site-snapshots/refresh.ts";
import { publish, snapshotDatabase } from "../yard-snapshots/fixtures.ts";
import { edgeReader } from "../yard-snapshots/edge-reader.ts";
import { YardSnapshotFormat } from "../yard-snapshots/format.ts";
import { memoryEdgeCache, memorySnapshotStore } from "../yard-snapshots/memory-store.ts";
import { pack } from "../yard-snapshots/objects.ts";
import { createYardSnapshots, type SnapshotReader } from "../yard-snapshots/reader.ts";
import { syncYardSnapshots } from "../yard-snapshots/sync.ts";
import type { EdgeCache } from "./document-cache.ts";
import { isRestorableGuestPage } from "./marketing-ingress.ts";
import { readBrowseLinks, serveCarSitemap, serveSitePage } from "./site-page-route.ts";

const { run, dispose } = snapshotDatabase();

afterAll(dispose);

function memoryCache() {
  const copies = new Map<string, Response>();

  return {
    copies,
    match: async (request: Request) => copies.get(request.url)?.clone(),
    put: async (request: Request, response: Response) => {
      copies.set(request.url, response);
    },
  };
}

const url = new URL("https://junkyardindex.com/");

/** The drawing files the site ships with. */
const assets = {
  fetch: async (request: Request) => {
    const file = Bun.file(
      new URL("../../../../marketing/dist/client" + new URL(request.url).pathname, import.meta.url),
    );

    return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 });
  },
};

const filled = Effect.gen(function* () {
  const memory = memorySnapshotStore();
  yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
  yield* publish("2", "Elkridge", [{ vin: "1FTFW1ET000000002" }], { name: "Elkridge East" });
  yield* syncYardSnapshots(memory.store);
  yield* refreshSite(memory.store, { refresh: "release", release: 1 });

  return memory;
});

const get = Effect.fnUntraced(function* (
  store: SnapshotReader,
  path: string,
  options: { method?: string; release?: string; cache?: EdgeCache } = {},
) {
  const { method = "GET", release = "a", cache = null } = options;
  const response = yield* serveSitePage(store, assets, url, path, method, release, cache);

  return response ? yield* Effect.promise(() => HttpServerResponse.toWeb(response).text()) : null;
});

test(
  "state, city and chain pages render from storage, and other paths are left alone",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = yield* filled;
        const state = yield* get(store, "/junkyards/maryland");
        expect(state).toStartWith("<!DOCTYPE html>");
        expect(state).toContain(
          '<link rel="canonical" href="https://junkyardindex.com/junkyards/maryland"',
        );
        expect(yield* get(store, "/junkyards/%6Daryland")).toBe(state);
        expect(yield* get(store, "/junkyards")).toContain("Maryland");
        expect(yield* get(store, "/junkyards/maryland/city/elkridge")).toContain("Elkridge");
        expect(yield* get(store, "/chains")).toContain("/chains/");
        expect(yield* get(store, "/junkyards/maryland", { method: "HEAD" })).toBe("");

        for (const path of [
          "/junkyards/nowhere",
          "/junkyards/Maryland",
          "/junkyards/maryland/city/nope",
          "/junkyards/maryland/town/elkridge",
          "/chains/nope",
        ])
          expect(yield* get(store, path)).toBeNull();
      }),
    ),
  60_000,
);

test(
  "a page is kept for one release, and its last good copy covers an outage of any release",
  () =>
    run(
      Effect.gen(function* () {
        const { store, reads } = yield* filled;
        const cache = memoryCache();
        const page = yield* get(store, "/junkyards/maryland", { cache });
        reads.length = 0;
        expect(yield* get(store, "/junkyards/maryland", { cache })).toBe(page);
        expect(reads).toEqual([]);
        yield* get(store, "/junkyards/maryland", { cache, release: "b" });
        expect(reads).toContain(SiteSnapshotFormat.indexKey);

        const down: SnapshotReader = { read: () => Effect.fail(new Error("R2 is unavailable")) };
        expect(yield* get(down, "/junkyards/maryland", { cache, release: "c" })).toBe(page);
        // Never a 404, which would drop the page from Google.
        expect(yield* get(down, "/chains", { cache }).pipe(Effect.isFailure)).toBe(true);
      }),
    ),
  60_000,
);

test(
  "through the edge copies, a page shows a second release's data once its own copy ages out",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = yield* filled;
        const cache = yield* memoryEdgeCache;
        const cached = edgeReader(store, () => cache);
        const first = yield* get(cached, "/junkyards/maryland", { cache });
        yield* publish("3", "Laurel", [{ vin: "1FTFW1ET000000003" }]);
        yield* syncYardSnapshots(store);
        yield* refreshSite(store, { refresh: "release", release: 2 });
        yield* TestClock.adjust("5 minutes");
        const second = yield* get(cached, "/junkyards/maryland", { cache });
        expect(first).not.toContain("Laurel");
        expect(second).toContain("Laurel");
      }),
    ),
  60_000,
);

test(
  "directory sitemaps and old inventory links come from the last yard sync",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const path = "/junkyards/maryland/pick-your-part-elkridge";
        yield* sql`UPDATE inventory.native_yard_directory SET catalog = ${JSON.stringify({
          hubs: [{ path, modified: 2_000 }],
          makes: [],
          chains: [],
          legacyPypPaths: { "17": path },
        })}::jsonb`;
        const { store } = yield* filled;
        yield* sql`TRUNCATE inventory.yard_page_publication CASCADE`;
        // A yard published mid-deploy, and the Worker being replaced rewrote the index without them.
        const { directory: _unknown, ...older } = yield* createYardSnapshots().readIndex(store);
        yield* store.write(YardSnapshotFormat.indexKey, pack(JSON.stringify(older)));
        const xml = yield* readDirectorySitemap(store, "hubs");
        expect(yield* Effect.promise(() => HttpServerResponse.toWeb(xml).text())).toContain(
          `<loc>https://junkyardindex.com${path}</loc>\n<lastmod>1970-01-01T00:00:02.000Z</lastmod>`,
        );
        const moved = yield* readLegacyInventory(store, "elkridge-17");
        expect([moved.status, moved.headers.location]).toEqual([308, path]);
        expect((yield* readLegacyInventory(store, "elkridge-18")).status).toBe(404);
      }),
    ),
  60_000,
);

test("the hub pages keep the header that stops Back from showing an old copy", async () => {
  const source = await Bun.file(new URL("../marketing.ts", import.meta.url)).text();
  const listed = /const documents = new Set\(\[(.*?)\]\)/su.exec(source)?.[1] ?? "";
  const documents = new Set([...listed.matchAll(/"([^"]+)"/gu)].map(([, path = ""]) => path));

  for (const path of ["/junkyards", "/chains", "/junkyards/texas", "/chains/pick-n-pull"])
    expect(isRestorableGuestPage(path, documents)).toBe(true);
});

test(
  "home, map, make and model pages, other spellings and former URLs all come from storage",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store, objects } = yield* filled;
        yield* sql`TRUNCATE inventory.vehicle, inventory.yard_page_publication, inventory.car_sitemap CASCADE`;

        const answer = Effect.fnUntraced(function* (path: string, method = "GET") {
          const response = yield* serveSitePage(store, assets, url, path, method, "a", null);

          if (!response) return null;
          const web = HttpServerResponse.toWeb(response);

          return {
            status: web.status,
            location: web.headers.get("location"),
            html: yield* Effect.promise(() => web.text()),
          };
        });

        const home = (yield* answer("/"))?.html ?? "";
        expect(home).toContain("Search every salvage yard at once");
        // The map on the home page downloads this file by the name the page computes.
        const [, list = ""] = /data-yards-path="([^"]+)"/u.exec(home) ?? [];
        expect(list).toMatch(/^\/_astro\/yards\..{8}\.js$/u);
        expect(objects.has("v1" + list)).toBe(true);

        expect((yield* answer("/map"))?.html).toContain("Salvage yard map");
        expect((yield* answer("/cars"))?.html).toContain("Junkyard inventory by make");
        expect((yield* answer("/cars/ford"))?.html).toContain("Ford at junkyards");
        expect((yield* answer("/cars/ford/f-150"))?.html).toContain("Ford F-150 at junkyards");

        const make = yield* answer("/cars/FORD");
        expect(make).toMatchObject({ status: 308, location: "/cars/ford" });
        expect(make?.html).toContain("https://junkyardindex.com/cars/ford");
        const model = yield* answer("/cars/ford/F150");
        expect(model).toMatchObject({ status: 308, location: "/cars/ford/f-150" });
        expect(model?.html).toContain("https://junkyardindex.com/cars/ford/f-150");
        expect((yield* answer("/cars/FORD", "HEAD"))?.html).toBe("");

        for (const path of ["/cars/not-a-make", "/cars/ford/not-a-model", "/cars/ford/f-150/extra"])
          expect(yield* answer(path)).toBeNull();

        // Only a slug may be encoded, and a file is never looked up as a page.
        for (const path of ["/m%61p", "/guides", "/_astro/app.12345678.js"])
          expect(yield* answer(path)).toBeNull();
      }),
    ),
  60_000,
);

test(
  "the pricing page still sells when no snapshot can be read",
  () =>
    run(
      Effect.gen(function* () {
        const down: SnapshotReader = { read: () => Effect.fail(new Error("R2 is unavailable")) };
        expect(yield* get(down, "/pricing")).toContain("Search by year range");
        const { store } = yield* filled;
        expect(yield* get(store, "/pricing")).toContain("Search by year range");
      }),
    ),
  60_000,
);

test(
  "the car sitemap and the search page's links come from storage",
  () =>
    run(
      Effect.gen(function* () {
        const memory = memorySnapshotStore();
        const cars = Array.from({ length: 20 }, (_, i) => ({ vin: `1FTFW1ET0000000${10 + i}` }));
        yield* publish("1", "Elkridge", cars);
        yield* syncYardSnapshots(memory.store);
        yield* refreshSite(memory.store, { refresh: "release", release: 1 });

        const sitemap = HttpServerResponse.toWeb(yield* serveCarSitemap(memory.store, "GET"));
        expect(sitemap.headers.get("content-type")).toStartWith("application/xml");
        const xml = yield* Effect.promise(() => sitemap.text());
        expect([...xml.matchAll(/<loc>([^<]+)</gu)].map(([, href]) => href)).toEqual([
          "https://junkyardindex.com/cars/ford",
          "https://junkyardindex.com/cars/ford/f-150",
        ]);

        expect(JSON.parse(yield* readBrowseLinks(memory.store))).toEqual({
          regions: [{ name: "Maryland", href: "/junkyards/maryland" }],
          makes: [{ name: "Ford", href: "/cars/ford" }],
        });
      }),
    ),
  60_000,
);

test(
  "home, make and state pages always show the same moment",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = yield* filled;

        const cars = Effect.gen(function* () {
          const [home, make, state] = yield* Effect.all([
            get(store, "/"),
            get(store, "/cars/ford"),
            get(store, "/junkyards/maryland"),
          ]);

          return [home, make, state].map((html) => html?.includes("Laurel"));
        });

        yield* publish("3", "Laurel", [{ vin: "1FTFW1ET000000003" }]);
        yield* syncYardSnapshots(store);
        expect(yield* cars).toEqual([false, false, false]);
        yield* refreshSite(store, { refresh: "release", release: 2 });
        expect(yield* cars).toEqual([true, true, true]);
      }),
    ),
  60_000,
);
