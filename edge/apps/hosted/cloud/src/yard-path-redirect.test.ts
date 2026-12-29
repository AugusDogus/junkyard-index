import { PgliteClient } from "@effect/sql-pglite";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "./migrations/directory-sitemap.ts";
import { createInventory } from "./migrations/inventory.ts";
import { createNativeYardDirectory } from "./migrations/native-yard-directory.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createSearch } from "./migrations/search.ts";
import { createSearchVisibility } from "./migrations/search-visibility.ts";
import { createSourceCensus } from "./migrations/source-census.ts";
import { createYardPageContexts } from "./migrations/yard-page-context.ts";
import { createYardPathRedirect } from "./migrations/yard-path-redirect.ts";
import { addYardLastSeenAt } from "./migrations/yard-last-seen-at.ts";
import { publishYardDirectory } from "./publication/directory.ts";
import { readYardPage } from "./yard-response.ts";
import { memorySnapshotStore } from "./yard-snapshots/memory-store.ts";
import { syncYardSnapshots } from "./yard-snapshots/sync.ts";

const setupSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createYardPageContexts;
  yield* createNativeYardDirectory;
  yield* createYardPathRedirect;
  yield* createSearch;
  yield* createYardPoints;
  yield* addYardLastSeenAt;
});

function parseRoute(path: string) {
  const parsed = YardDetailRoute.parse(path);

  if (!parsed) throw new Error(`Expected valid yard route for ${path}`);

  return parsed;
}

test("renaming a yard during publishYardDirectory preserves 308 redirects across root, make, and multi-hop renames", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const { store } = memorySnapshotStore();
      const sql = yield* SqlClient.SqlClient;
      const t0 = 1_797_000_000_000;
      const t1 = t0 + 60_000;
      const t2 = t1 + 60_000;
      const t3 = t2 + 60_000;

      const sha = "a".repeat(64);

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', ${JSON.stringify([{ source: "pyp", publishedAt: t0 }])})`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${t0}, 1, ${JSON.stringify([
          { name: "Chrysler", slug: "chrysler", key: "CHRYSLER", count: 1, models: [] },
        ])}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', '1247', 'Pick Your Part - Original Lot', 'Baltimore', 'MD', 39.3, -76.5, ${t0})`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES (
          '1C3CCCAB0DN500001', 'pyp', '1247', 'Pick Your Part - Original Lot', 'Baltimore', 'Maryland', 'MD',
          2013, 'Chrysler', '200', 39.3, -76.5, ${t0}, ${t0}
        )`;

      const initialInputs = [
        {
          source: "pyp" as const,
          code: "1247",
          name: "Pick Your Part - Original Lot",
          city: "Baltimore",
          state: "MD",
          lat: 39.3,
          lng: -76.5,
          count: 1,
          inventoryUrl: null,
          publishedAt: t0,
          departedAt: null,
          metadata: null,
          check: { at: t0, lastArrivalAt: t0 },
        },
      ];

      const [initialContext] = YardContext.contexts(initialInputs, {
        capturedAt: t0,
        publications: [{ source: "pyp", publishedAt: t0 }],
        ownerHidden: [],
      });

      if (!initialContext) throw new Error("Expected initial yard context");

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, ${JSON.stringify(initialInputs)}::jsonb, ${t0}, '[]'::jsonb,
          '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${initialContext.yard.path.href}, 'pyp', '1247', ${JSON.stringify(initialContext)}::jsonb)`;

      // Rename 1: "Original Lot" -> "Middle Lot"
      yield* sql`UPDATE inventory.yard SET name = 'Pick Your Part - Middle Lot', updated_at = ${t1}
        WHERE source = 'pyp' AND code = '1247'`;

      yield* sql.withTransaction(
        publishYardDirectory({
          source: "pyp",
          affected: [{ source: "pyp", code: "1247" }],
          accepted: new Set(["pyp:1247"]),
          arrivals: new Map(),
          committedAt: t1,
        }),
      );
      yield* syncYardSnapshots(store);

      const oldPath = "/junkyards/maryland/pick-your-part-original-lot-baltimore";
      const midPath = "/junkyards/maryland/pick-your-part-middle-lot-baltimore";

      const rootRedirect = HttpServerResponse.toWeb(
        yield* readYardPage(store, oldPath, parseRoute(oldPath), "canonical"),
      );

      expect(rootRedirect.status).toBe(308);
      expect(rootRedirect.headers.get("location")).toBe(midPath);

      const makePath = oldPath + "/make/chrysler";

      const makeRedirect = HttpServerResponse.toWeb(
        yield* readYardPage(store, makePath, parseRoute(makePath), "redirect-metadata"),
      );

      expect(makeRedirect.status).toBe(308);
      expect(makeRedirect.headers.get("location")).toBe(midPath + "/make/chrysler");
      const meta = yield* Effect.promise(() => makeRedirect.json());
      expect(meta).toMatchObject({ canonical: midPath + "/make/chrysler" });

      // Rename 2: "Middle Lot" -> "Final Lot" (multi-hop resolves in a single 308 hop)
      yield* sql`UPDATE inventory.yard SET name = 'Pick Your Part - Final Lot', updated_at = ${t2}
        WHERE source = 'pyp' AND code = '1247'`;

      yield* sql.withTransaction(
        publishYardDirectory({
          source: "pyp",
          affected: [{ source: "pyp", code: "1247" }],
          accepted: new Set(["pyp:1247"]),
          arrivals: new Map(),
          committedAt: t2,
        }),
      );
      yield* syncYardSnapshots(store);

      const finalPath = "/junkyards/maryland/pick-your-part-final-lot-baltimore";

      const singleHop = HttpServerResponse.toWeb(
        yield* readYardPage(store, oldPath, parseRoute(oldPath), "canonical"),
      );

      expect(singleHop.status).toBe(308);
      expect(singleHop.headers.get("location")).toBe(finalPath);

      // Revert back to original name: clears old redirect row so no redirect loop occurs
      yield* sql`UPDATE inventory.yard SET name = 'Pick Your Part - Original Lot', updated_at = ${t3}
        WHERE source = 'pyp' AND code = '1247'`;

      yield* sql.withTransaction(
        publishYardDirectory({
          source: "pyp",
          affected: [{ source: "pyp", code: "1247" }],
          accepted: new Set(["pyp:1247"]),
          arrivals: new Map(),
          committedAt: t3,
        }),
      );
      yield* syncYardSnapshots(store);

      const restored = HttpServerResponse.toWeb(
        yield* readYardPage(store, oldPath, parseRoute(oldPath), "canonical"),
      );

      expect(restored.status).toBe(200);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("historical PYP renamed paths redirect 308 to their live canonical yard and subpaths", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const { store } = memorySnapshotStore();
      const sql = yield* SqlClient.SqlClient;
      const now = 1_797_000_000_000;
      const sha = "b".repeat(64);

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${now}, '[]', ${JSON.stringify([{ source: "pyp", publishedAt: now }])})`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${now}, 1, ${JSON.stringify([
          { name: "Chrysler", slug: "chrysler", key: "CHRYSLER", count: 1, models: [] },
        ])}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', '1247', 'Pick Your Part - Baltimore - Erdman Ave', 'Baltimore', 'MD', 39.3, -76.5, ${now})`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES (
          '1C3CCCAB0DN500002', 'pyp', '1247', 'Pick Your Part - Baltimore - Erdman Ave', 'Baltimore', 'Maryland', 'MD',
          2013, 'Chrysler', '200', 39.3, -76.5, ${now}, ${now}
        )`;

      const input = {
        source: "pyp" as const,
        code: "1247",
        name: "Pick Your Part - Baltimore - Erdman Ave",
        city: "Baltimore",
        state: "MD",
        lat: 39.3,
        lng: -76.5,
        count: 1,
        inventoryUrl: null,
        publishedAt: now,
        departedAt: null,
        metadata: null,
        check: { at: now, lastArrivalAt: now },
      };

      const [liveContext] = YardContext.contexts([input], {
        capturedAt: now,
        publications: [{ source: "pyp", publishedAt: now }],
        ownerHidden: [],
      });

      if (!liveContext) throw new Error("Expected live Erdman context");

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, ${JSON.stringify([input])}::jsonb, ${now}, '[]'::jsonb, '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${liveContext.yard.path.href}, 'pyp', '1247', ${JSON.stringify(liveContext)}::jsonb)`;

      // The first directory's address for a yard that left for months and came back renamed.
      const firstPath = "/junkyards/maryland/first-name-baltimore";
      yield* sql`INSERT INTO inventory.yard_page_context (path, source, code, context)
        VALUES (${firstPath}, 'pyp', '1247', ${JSON.stringify({
          yard: { path: { href: firstPath }, source: "pyp", code: "1247" },
        })}::jsonb)`;

      yield* syncYardSnapshots(store);

      const returned = HttpServerResponse.toWeb(
        yield* readYardPage(store, firstPath, parseRoute(firstPath), "canonical"),
      );

      expect([returned.status, returned.headers.get("location")]).toEqual([
        308,
        liveContext.yard.path.href,
      ]);

      const oldRoot = "/junkyards/maryland/pick-your-part-erdman-baltimore";
      const oldMake = oldRoot + "/make/chrysler";
      const newRoot = "/junkyards/maryland/pick-your-part-baltimore-erdman-ave";

      const rootRes = HttpServerResponse.toWeb(
        yield* readYardPage(store, oldRoot, parseRoute(oldRoot), "canonical"),
      );

      expect(rootRes.status).toBe(308);
      expect(rootRes.headers.get("location")).toBe(newRoot);

      const makeRes = HttpServerResponse.toWeb(
        yield* readYardPage(store, oldMake, parseRoute(oldMake), "canonical"),
      );

      expect(makeRes.status).toBe(308);
      expect(makeRes.headers.get("location")).toBe(newRoot + "/make/chrysler");
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
