import assert from "node:assert/strict";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { Effect, Schema } from "effect";
import { YardDocument } from "../src/infrastructure/yard-page-route.ts";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { readDirectorySitemap } from "../src/directory-sitemap.ts";
import { readYardPage } from "../src/yard-response.ts";
import { memorySnapshotStore } from "../src/yard-snapshots/memory-store.ts";
import { syncYardSnapshots } from "../src/yard-snapshots/sync.ts";

const base = "/junkyards/ohio/lkq-pick-your-part-";

const routes = ["a", "b"].flatMap((code) => [
  base + code + "-dayton",
  base + code + "-dayton/make/ford",
]);

export const seedYardDirectory = Effect.fnUntraced(function* (at: number) {
  const sql = yield* SqlClient.SqlClient;

  const input = {
    source: "pyp" as const,
    code: "A",
    name: "A",
    city: "Dayton",
    state: "OH",
    lat: 40,
    lng: -80,
    inventoryUrl: null,
    count: 1,
    metadata: null,
    check: null,
    departedAt: null,
    publishedAt: at,
  };

  const publications = [{ source: input.source, publishedAt: at }] as const;

  const [context] = YardContext.contexts([input], {
    capturedAt: at,
    publications,
    ownerHidden: [],
  });

  assert(context);
  yield* sql`INSERT INTO inventory.search_visibility VALUES(true,${at},'[]',${JSON.stringify(publications)}::jsonb)`;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES('pyp','A','A','Dayton','OH',${at})`;
  yield* sql`INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,location_city,state,state_abbr,lat,lng,first_seen_at,last_seen_at,first_sighting)
    VALUES('VIN00000','pyp',2000,'Oldsmobile','88','A','A','Dayton','Ohio','OH',40,-80,${at},${at},'yard_backfill')`;
  yield* sql`INSERT INTO inventory.yard_page_publication VALUES(true,repeat('a',64),repeat('b',64),${at},1,
    '[{"key":"OLDSMOBILE","name":"Oldsmobile","slug":"oldsmobile","models":[]}]')`;
  yield* sql`INSERT INTO inventory.yard_page_context(path,source,code,context)
    VALUES(${context.yard.path.href},'pyp','A',${JSON.stringify(context)}::jsonb)`;
  yield* sql`INSERT INTO inventory.directory_sitemap(kind,entries,projection_sequence,captured_at,capture_sha256)
    VALUES('makes','[]',1,${at},repeat('b',64))`;
  yield* sql`INSERT INTO inventory.native_yard_directory(singleton,inputs) VALUES(true,${JSON.stringify([input])}::jsonb)`;
});

export const readDirectoryFixture = Effect.gen(function* () {
  const statuses = [];
  const { store } = memorySnapshotStore();
  yield* syncYardSnapshots(store);

  for (const path of routes) {
    const route = YardDetailRoute.parse(path);
    assert(route);
    const response = HttpServerResponse.toWeb(yield* readYardPage(store, path, route));

    if (response.ok) {
      const page = yield* Schema.decodeUnknownEffect(YardDocument)(
        yield* Effect.promise(() => response.json()),
      );

      assert.equal(page.canonical, path);
    }

    statuses.push(response.status);
  }

  const sitemap = HttpServerResponse.toWeb(yield* readDirectorySitemap(store, "makes"));

  const xml = yield* Effect.promise(() => sitemap.text());
  assert.equal(sitemap.status, 200);

  return {
    statuses,
    entries: [...xml.matchAll(/<loc>([^<]+)<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/gu)].map(
      ([, href, at]) => ({ href, at }),
    ),
  };
});

export function verifyDirectoryFixture(
  result: Effect.Success<typeof readDirectoryFixture>,
  at: number,
) {
  assert.deepEqual(result.statuses, [200, 200, 200, 200]);
  assert.deepEqual(
    result.entries,
    ["a", "b"].map((code) => ({
      href: "https://junkyardindex.com" + base + code + "-dayton/make/ford",
      at: new Date(at).toISOString(),
    })),
  );
}
