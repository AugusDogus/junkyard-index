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
import { serveSitePage } from "./site-page-route.ts";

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
  const response = yield* serveSitePage(store, path, method, release, cache);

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
          "/cars",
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
