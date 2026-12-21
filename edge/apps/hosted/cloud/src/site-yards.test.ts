import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "./migrations/directory-sitemap.ts";
import { createInventory } from "./migrations/inventory.ts";
import { createNativeYardDirectory } from "./migrations/native-yard-directory.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createYardPageContexts } from "./migrations/yard-page-context.ts";
import { refreshDirectoryInputs } from "./publication/directory-inputs.ts";
import { readSiteYards } from "./site-yards.ts";

const setupSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createNativeYardDirectory;
});

test("refreshDirectoryInputs advances yard check.at on native publish without ordinaryCheckedAt", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const staleAt = 1_797_059_308_718;
      const freshAt = 1_797_830_000_000;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
        ('wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'TX', 31.05, -97.46, ${freshAt}),
        ('wrenchapart', 'lubbock', 'Wrench-A-Part - Lubbock', 'Lubbock', 'TX', 33.58, -101.85, ${staleAt}),
        ('picknpullsa', 'san-antonio', 'PICK-n-PULL San Antonio', 'San Antonio', 'TX', 29.31, -98.58, ${freshAt})`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES
          ('1FAHP3FN6BW100001', 'wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'Texas', 'TX',
           2018, 'Ford', 'F-150', 31.05, -97.46, ${staleAt}, ${freshAt}),
          ('1FAHP3FN6BW100002', 'wrenchapart', 'lubbock', 'Wrench-A-Part - Lubbock', 'Lubbock', 'Texas', 'TX',
           2019, 'Ford', 'F-150', 33.58, -101.85, ${staleAt}, ${staleAt}),
          ('1FAHP3FN6BW100003', 'picknpullsa', 'san-antonio', 'PICK-n-PULL San Antonio', 'San Antonio', 'Texas', 'TX',
           2020, 'Ford', 'F-150', 29.31, -98.58, ${freshAt}, ${freshAt})`;

      const previous = [
        {
          source: "wrenchapart" as const,
          code: "belton",
          name: "Wrench-A-Part - Belton",
          city: "Belton",
          state: "TX",
          lat: 31.05,
          lng: -97.46,
          inventoryUrl: null,
          metadata: null,
          count: 1,
          check: { at: staleAt, lastArrivalAt: staleAt },
          departedAt: null,
          publishedAt: staleAt,
        },
        {
          source: "wrenchapart" as const,
          code: "lubbock",
          name: "Wrench-A-Part - Lubbock",
          city: "Lubbock",
          state: "TX",
          lat: 33.58,
          lng: -101.85,
          inventoryUrl: null,
          metadata: null,
          count: 1,
          check: { at: staleAt, lastArrivalAt: staleAt },
          departedAt: null,
          publishedAt: staleAt,
        },
      ];

      const updatedWrench = yield* refreshDirectoryInputs(
        previous,
        new Map([
          ["wrenchapart:belton", 1],
          ["wrenchapart:lubbock", 1],
        ]),
        {
          source: "wrenchapart",
          affected: [
            { source: "wrenchapart", code: "belton" },
            { source: "wrenchapart", code: "lubbock" },
          ],
          accepted: new Set(["wrenchapart:belton"]),
          arrivals: new Map([["wrenchapart:belton", freshAt]]),
          committedAt: freshAt,
        },
      );

      const belton = updatedWrench.find((y) => y.code === "belton");
      const lubbock = updatedWrench.find((y) => y.code === "lubbock");

      expect(belton?.check?.at).toBe(freshAt);
      expect(belton?.publishedAt).toBe(freshAt);
      expect(lubbock?.check?.at).toBe(staleAt);

      const withNewProvider = yield* refreshDirectoryInputs(
        updatedWrench,
        new Map([
          ["wrenchapart:belton", 1],
          ["wrenchapart:lubbock", 1],
          ["picknpullsa:san-antonio", 1],
        ]),
        {
          source: "picknpullsa",
          affected: [{ source: "picknpullsa", code: "san-antonio" }],
          accepted: new Set(["picknpullsa:san-antonio"]),
          arrivals: new Map([["picknpullsa:san-antonio", freshAt]]),
          committedAt: freshAt,
        },
      );

      const sanAntonio = withNewProvider.find((y) => y.source === "picknpullsa");

      expect(sanAntonio?.check?.at).toBe(freshAt);
      expect(sanAntonio?.publishedAt).toBe(freshAt);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
});

test("readSiteYards uses current_yard_context and fresh crawl_publication committed_at", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const staleAt = 1_797_059_308_718;
      const freshAt = 1_797_830_000_000;
      const sha = "a".repeat(64);

      const taxonomy = JSON.stringify([
        { key: "ford", name: "Ford", slug: "ford", models: [{ name: "F-150", slug: "f-150" }] },
      ]);

      yield* sql`INSERT INTO inventory.yard_page_publication(singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES(true, ${sha}, ${sha}, ${staleAt}, 1, ${taxonomy}::jsonb)`;
      yield* sql`INSERT INTO inventory.native_yard_directory(singleton, inputs, committed_at, taxonomy, catalog)
        VALUES(true, '[]'::jsonb, ${freshAt}, ${taxonomy}::jsonb, '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":[]}'::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
        ('wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'TX', 31.05, -97.46, ${freshAt}),
        ('picknpullsa', 'san-antonio', 'PICK-n-PULL San Antonio', 'San Antonio', 'TX', 29.31, -98.58, ${freshAt}),
        ('ddauto', 'main', 'DD Auto Parts', 'Houston', 'TX', 29.76, -95.36, ${staleAt})`;

      yield* sql`INSERT INTO inventory.native_yard_context(path, source, code, context) VALUES
        ('/junkyards/texas/wrench-a-part-belton', 'wrenchapart', 'belton',
         ${JSON.stringify({
           yard: {
             source: "wrenchapart",
             code: "belton",
             path: { href: "/junkyards/texas/wrench-a-part-belton" },
             check: { at: staleAt, lastArrivalAt: staleAt },
           },
         })}::jsonb),
        ('/junkyards/texas/pick-n-pull-san-antonio', 'picknpullsa', 'san-antonio',
         ${JSON.stringify({
           yard: {
             source: "picknpullsa",
             code: "san-antonio",
             path: { href: "/junkyards/texas/pick-n-pull-san-antonio" },
             check: { at: null, lastArrivalAt: freshAt },
           },
         })}::jsonb),
        ('/junkyards/texas/dd-auto-parts', 'ddauto', 'main',
         ${JSON.stringify({
           yard: {
             source: "ddauto",
             code: "main",
             path: { href: "/junkyards/texas/dd-auto-parts" },
             check: { at: staleAt, lastArrivalAt: staleAt },
           },
         })}::jsonb)`;

      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at) VALUES
        ('wrenchapart', 'belton', '2026-12-21'::date, ${freshAt - 5000}, repeat('a', 64), 100, 100, ${freshAt}),
        ('picknpullsa', 'san-antonio', '2026-12-21'::date, ${freshAt - 5000}, repeat('b', 64), 100, 100, ${freshAt})`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES
          ('1FAHP3FN6BW200001', 'wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'Texas', 'TX',
           2018, 'Ford', 'F-150', 31.05, -97.46, ${staleAt}, ${freshAt}),
          ('1FAHP3FN6BW200002', 'picknpullsa', 'san-antonio', 'PICK-n-PULL San Antonio', 'San Antonio', 'Texas', 'TX',
           2020, 'Ford', 'F-150', 29.31, -98.58, ${freshAt}, ${freshAt}),
          ('1FAHP3FN6BW200003', 'ddauto', 'main', 'DD Auto Parts', 'Houston', 'Texas', 'TX',
           2017, 'Ford', 'F-150', 29.76, -95.36, ${staleAt}, ${staleAt})`;

      const yards = yield* readSiteYards([]);
      const bySource = new Map(yards.map((y) => [y.source, y]));

      expect(bySource.get("wrenchapart")?.check).toEqual({ at: freshAt });
      expect(bySource.get("picknpullsa")?.check).toEqual({ at: freshAt });
      expect(bySource.get("ddauto")?.check).toEqual({ at: staleAt });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
});
