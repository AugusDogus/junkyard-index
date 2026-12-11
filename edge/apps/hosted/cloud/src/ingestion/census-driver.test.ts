import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createSearch } from "../migrations/search.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { runSourceDailyIngestion } from "./census-driver.ts";
import type { ChunkRunner } from "./container-client.ts";
import { listSourceDays } from "./day-store.ts";

const makeYard = (source: CensusYard["source"], code: string, name: string): CensusYard => ({
  source,
  code,
  name,
  operator: name,
  address: "100 Main St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  lat: 41.88,
  lng: -87.63,
  websiteUrl: "https://example.invalid",
  phone: null,
  email: null,
});

const makeVehicle = (
  source: CensusVehicle["source"],
  locationCode: string,
  index: number,
  availableDate: string,
): CensusVehicle => ({
  source,
  vin: `1AERO000000${String(index).padStart(6, "0")}`,
  year: 2018,
  make: "Honda",
  model: "Civic",
  color: "Silver",
  stockNumber: `STK-${index}`,
  imageUrl: null,
  availableDate,
  locationCode,
  locationName: "Aero Auto Parts",
  locationCity: "Chicago",
  state: "Illinois",
  stateAbbr: "IL",
  lat: 41.88,
  lng: -87.63,
  section: null,
  row: "A1",
  space: null,
  detailsUrl: null,
  partsUrl: null,
  pricesUrl: null,
  engine: null,
  trim: null,
  transmission: null,
});

const setupSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createSearch;
  yield* addPackedSearchCards;
  yield* createDefaultCountReceipt;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* createAcceptedCensusBaseline;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createNativeYardDirectory;
  yield* createSourcePause;
  yield* createVehicleObservation;
  yield* createIngestionSourceDay;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES(true, repeat('0', 64), 1, 0, 0, 0)`;
});

test("runs multi-chunk ingestion across >1000 vehicles, publishes atomically, and skips duplicate day runs", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const today = new Date().toISOString().slice(0, 10);
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const chunk1Vehicles = Array.from({ length: 600 }, (_, i) =>
        makeVehicle("aero", "chicago", i + 1, arrivalIso),
      );

      const chunk2Vehicles = Array.from({ length: 500 }, (_, i) =>
        makeVehicle("aero", "chicago", i + 601, arrivalIso),
      );

      let calls = 0;

      const runner: ChunkRunner = {
        runChunk: () => {
          calls += 1;

          if (calls === 1)
            return Effect.succeed({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 2 },
              pagesProcessed: 1,
              raw: 600,
              processed: 600,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: chunk1Vehicles,
              yards: [yard],
              observedVins: [],
              errors: [],
            });

          return Effect.succeed({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 3 },
            pagesProcessed: 1,
            raw: 500,
            processed: 500,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: chunk2Vehicles,
            yards: [yard],
            observedVins: [],
            errors: [],
          });
        },
      };

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day: today,
        runId: "aero-run-1",
        runner,
      });

      expect(outcome).toEqual({
        source: "aero",
        day: today,
        runId: "aero-run-1",
        status: "published",
        accepted: 1100,
        observed: 1100,
        yards: 1,
      });
      expect(calls).toBe(2);

      const [counts] = yield* sql<{ vehicles: number; searchRows: number }>`SELECT
        (SELECT count(*)::integer FROM inventory.vehicle WHERE source='aero' AND missing_since_at IS NULL) AS vehicles,
        (SELECT count(*)::integer FROM search.vehicle WHERE source='aero') AS "searchRows"`;

      expect(counts).toEqual({ vehicles: 1100, searchRows: 1100 });

      const days = yield* listSourceDays(today);
      expect(days).toHaveLength(1);
      expect(days[0]?.published).toBe(true);
      expect(days[0]?.attempts).toBe(1);

      // Re-running on the same UTC day skips immediately without calling the chunk runner.
      const second = yield* runSourceDailyIngestion({
        source: "aero",
        day: today,
        runId: "aero-run-2",
        runner,
      });

      expect(second.status).toBe("already_published");
      expect(calls).toBe(2);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
});

test("rejects below-floor runs cleanly and honors paused sources", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const today = new Date().toISOString().slice(0, 10);
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();

      // Aero minimum floor is 43; return only 5 vehicles -> must reject cleanly.
      const lowRunner: ChunkRunner = {
        runChunk: () =>
          Effect.succeed({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { done: true },
            pagesProcessed: 1,
            raw: 5,
            processed: 5,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: Array.from({ length: 5 }, (_, i) =>
              makeVehicle("aero", "chicago", i + 1, arrivalIso),
            ),
            yards: [makeYard("aero", "chicago", "Aero Auto Parts")],
            observedVins: [],
            errors: [],
          }),
      };

      const rejected = yield* runSourceDailyIngestion({
        source: "aero",
        day: today,
        runId: "aero-low",
        runner: lowRunner,
      });

      expect(rejected.status).toBe("rejected");
      const days = yield* listSourceDays(today);
      expect(days[0]?.validationRejected).toBe(true);
      expect(days[0]?.published).toBe(false);

      // Paused source never invokes runner.
      yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
        VALUES(true, 1000, '["aviation"]'::jsonb, '[]'::jsonb, 'native')`;

      let invoked = false;

      const pausedRunner: ChunkRunner = {
        runChunk: () => {
          invoked = true;

          return Effect.die("Should not run paused source");
        },
      };

      const skipped = yield* runSourceDailyIngestion({
        source: "aviation",
        day: today,
        runId: "aviation-paused",
        runner: pausedRunner,
      });

      expect(skipped.status).toBe("paused_source");
      expect(invoked).toBe(false);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
});
