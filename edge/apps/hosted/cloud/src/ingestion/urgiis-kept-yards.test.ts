import { PgliteClient } from "@effect/sql-pglite";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertInbox } from "../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { allowSameDayOperatorRepublish } from "../migrations/same-day-operator-republish.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { seedSourceCensusBaseline } from "../publication/baseline.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { runSourceDailyIngestion } from "./census-driver.ts";
import {
  extractUrgiisModelSlug,
  resolveUrgiisKeptYards,
  selectUrgiisKeptVehicles,
  wrapUrgiisChunkRunner,
} from "./urgiis-kept-yards.ts";

const makeUrgYard = (code: string): CensusYard => ({
  source: "urgiis",
  code,
  name: `Yard ${code}`,
  operator: `Yard ${code}`,
  address: "100 Main St",
  city: "Kansas City",
  state: "MO",
  postalCode: "64101",
  lat: 39.0997,
  lng: -94.5786,
  websiteUrl: "https://example.invalid",
  phone: null,
  email: null,
});

const makeUrgCar = (
  code: string,
  index: number,
  opts: {
    readonly make: string;
    readonly model: string;
    readonly detailsUrl: string;
    readonly availableDate: string;
  },
): CensusVehicle => ({
  source: "urgiis",
  vin: `1URGK${code.slice(0, 3).toUpperCase().padEnd(3, "X")}${String(index).padStart(9, "0")}`,
  year: 2018,
  make: opts.make,
  model: opts.model,
  color: "Silver",
  stockNumber: `S${index}`,
  imageUrl: null,
  availableDate: opts.availableDate,
  locationCode: code,
  locationName: `Yard ${code}`,
  locationCity: "Kansas City",
  state: "Missouri",
  stateAbbr: "MO",
  lat: 39.0997,
  lng: -94.5786,
  section: null,
  row: "A1",
  space: null,
  detailsUrl: opts.detailsUrl,
  partsUrl: null,
  pricesUrl: null,
  engine: null,
  trim: null,
  transmission: null,
});

test("extractUrgiisModelSlug matches both /parts/ and /used-parts/ paths and returns null for /latest-arrivals/", () => {
  expect(extractUrgiisModelSlug("https://norbsauto.com/parts/CHEVROLET/EQUINOX/12345/2018")).toBe(
    "CHEVROLET/EQUINOX",
  );
  expect(extractUrgiisModelSlug("https://stroudauto.com/used-parts/FORD/F150/9988/2019")).toBe(
    "FORD/F150",
  );
  expect(extractUrgiisModelSlug("https://dings.com/latest-arrivals/")).toBeNull();
  expect(extractUrgiisModelSlug(null)).toBeNull();
});

test("selectUrgiisKeptVehicles keeps unreadable /parts/ and /used-parts/ cars and ambiguous /latest-arrivals/ cars unless their make/model was read in full", () => {
  const kept = selectUrgiisKeptVehicles(
    [
      {
        vin: "V_UNREAD_PARTS",
        location_code: "fitz",
        make: "Chevrolet",
        model: "Equinox",
        source_make: "CHEVROLET",
        source_model: "EQUINOX",
        details_url: "https://fitz.example.com/parts/CHEVROLET/EQUINOX/S1/2018",
      },
      {
        vin: "V_UNREAD_USED",
        location_code: "fitz",
        make: "Chevrolet",
        model: "Equinox",
        source_make: "CHEVROLET",
        source_model: "EQUINOX",
        details_url: "https://fitz.example.com/used-parts/CHEVROLET/EQUINOX/S2/2018",
      },
      {
        vin: "V_READ_CIVIC",
        location_code: "fitz",
        make: "Honda",
        model: "Civic",
        source_make: "HONDA",
        source_model: "CIVIC",
        details_url: "https://fitz.example.com/parts/HONDA/CIVIC/S3/2018",
      },
      {
        vin: "V_AMBIG_UNREAD",
        location_code: "fitz",
        make: "Ford",
        model: "Escape",
        source_make: "FORD",
        source_model: "ESCAPE",
        details_url: "https://fitz.example.com/latest-arrivals/",
      },
      {
        vin: "V_AMBIG_READ",
        location_code: "fitz",
        make: "Honda",
        model: "Civic",
        source_make: "HONDA",
        source_model: "CIVIC",
        details_url: "https://fitz.example.com/latest-arrivals/",
      },
    ],
    {
      code: "fitz",
      unreadableModels: ["CHEVROLET/EQUINOX"],
      readModels: [{ make: "HONDA", model: "CIVIC" }],
    },
  );

  expect(kept.map((k) => k.vin)).toEqual(["V_UNREAD_PARTS", "V_UNREAD_USED", "V_AMBIG_UNREAD"]);
});

test("wrapUrgiisChunkRunner resolves preservedModels into general keptYards end-to-end with runSourceDailyIngestion", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
      yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 37)`;
      yield* createInventory;
      yield* createSearch;
      yield* addVehicleSpecFilters;
      yield* addYardLastSeenAt;
      yield* addPackedSearchCards;
      yield* createDefaultCountReceipt;
      yield* createYardPoints;
      yield* verifyFromYardPoints;
      yield* createDirectorySitemaps;
      yield* addLegacyInventoryPaths;
      yield* createYardPageContexts;
      yield* createNativeYardDirectory;
      yield* createReconciliations;
      yield* createCrawlerPublication;
      yield* createVehicleObservation;
      yield* createSourceCensus;
      yield* createAcceptedCensusBaseline;
      yield* createSearchVisibility;
      yield* createAuth;
      yield* createAlertPreferences;
      yield* createAlertHandoff;
      yield* createAlertInbox;
      yield* createIngestionSourceDay;
      yield* addIngestionSourceDayFailedAttempts;
      yield* createSourcePause;
      yield* addPublicationClock;
      yield* allowSameDayOperatorRepublish;
      yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
        VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;
      yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
        VALUES(true, repeat('0', 64), 1, 0, 0, 0)`;

      const clock = yield* TestClock.make();
      const day1 = "2026-12-24";
      const day2 = "2026-12-25";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const day2Ms = Date.parse(`${day2}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      // fitz floor = 181. Seed 200 cars: 145 Civics + 45 Equinox (/used-parts/) + 5 Escape (/latest-arrivals/) + 5 Civic (/latest-arrivals/).
      const civics = Array.from({ length: 145 }, (_, i) =>
        makeUrgCar("fitz", i + 1, {
          make: "Honda",
          model: "Civic",
          detailsUrl: `https://fitz.example.com/used-parts/HONDA/CIVIC/S${i + 1}/2018`,
          availableDate: arrivalIso,
        }),
      );

      const equinoxes = Array.from({ length: 45 }, (_, i) =>
        makeUrgCar("fitz", 1000 + i + 1, {
          make: "Chevrolet",
          model: "Equinox",
          detailsUrl: `https://fitz.example.com/used-parts/CHEVROLET/EQUINOX/S${1000 + i + 1}/2018`,
          availableDate: arrivalIso,
        }),
      );

      const ambigEscapes = Array.from({ length: 5 }, (_, i) =>
        makeUrgCar("fitz", 2000 + i + 1, {
          make: "Ford",
          model: "Escape",
          detailsUrl: "https://fitz.example.com/latest-arrivals/",
          availableDate: arrivalIso,
        }),
      );

      const ambigCivics = Array.from({ length: 5 }, (_, i) =>
        makeUrgCar("fitz", 3000 + i + 1, {
          make: "Honda",
          model: "Civic",
          detailsUrl: "https://fitz.example.com/latest-arrivals/",
          availableDate: arrivalIso,
        }),
      );

      yield* seedSourceCensusBaseline({
        source: "urgiis",
        runId: "urg-seed",
        publishedAt: day1Ms - 86_400_000,
        accepted: 200,
        sha256: "c".repeat(64),
        yards: [{ code: "fitz", accepted: 200 }],
      });

      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "urgiis",
        day: day1,
        runId: "urg-d1",
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "urgiis",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 200,
              processed: 200,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...civics, ...equinoxes, ...ambigEscapes, ...ambigCivics],
              yards: [makeUrgYard("fitz")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");

      yield* sql`UPDATE inventory.source_census
        SET receipt = jsonb_set(receipt, '{committedAt}', to_jsonb(${day1Ms + 1_000}::bigint))
        WHERE source = 'urgiis' AND day = ${day1}::date`;

      const [day1Row] = yield* sql<{ last_seen_at: number }>`
        SELECT last_seen_at::float8 AS last_seen_at FROM inventory.vehicle
        WHERE source = 'urgiis' AND location_code = 'fitz' LIMIT 1`;

      const day1SeenAt = day1Row?.last_seen_at ?? 0;

      // Day 2: 145 Civics confirmed + Equinox unreadable -> 45 Equinox + 5 ambiguous Escape kept (50/195 = 25.6% <= 30%, 195 >= 181 floor),
      // while 5 ambiguous Civics (matching readModels) are marked missing!
      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const wrappedRunner = wrapUrgiisChunkRunner(
        {
          runChunk: () =>
            Effect.succeed({
              source: "urgiis",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 145,
              processed: 145,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: civics,
              yards: [makeUrgYard("fitz")],
              preservedModels: [
                {
                  code: "fitz",
                  unreadableModels: ["CHEVROLET/EQUINOX"],
                  readModels: [{ make: "HONDA", model: "CIVIC" }],
                },
              ],
              observedVins: [],
              errors: [],
            }),
        },
        (specs) =>
          resolveUrgiisKeptYards(specs).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      );

      const d2 = yield* runSourceDailyIngestion({
        source: "urgiis",
        day: day2,
        runId: "urg-d2",
        runner: wrappedRunner,
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2.status).toBe("published");

      if (d2.status === "published") {
        expect(d2.observed).toBe(145);
        expect(d2.accepted).toBe(145);
      }

      const [keptEquinox] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle
        WHERE model = 'Equinox' AND missing_since_at IS NULL AND last_seen_at = ${day1SeenAt}`;

      const [keptEscapes] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle
        WHERE model = 'Escape' AND missing_since_at IS NULL AND last_seen_at = ${day1SeenAt}`;

      const [missingAmbigCivics] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle
        WHERE details_url = 'https://fitz.example.com/latest-arrivals/' AND model = 'Civic' AND missing_since_at IS NOT NULL`;

      expect(keptEquinox?.n).toBe(45);
      expect(keptEscapes?.n).toBe(5);
      expect(missingAmbigCivics?.n).toBe(5);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("when one URG yard crosses >30% kept vehicles, only that yard is preserved in source_census_published_yard while sibling URG yards still publish cleanly", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
      yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 37)`;
      yield* createInventory;
      yield* createSearch;
      yield* addVehicleSpecFilters;
      yield* addYardLastSeenAt;
      yield* addPackedSearchCards;
      yield* createDefaultCountReceipt;
      yield* createYardPoints;
      yield* verifyFromYardPoints;
      yield* createDirectorySitemaps;
      yield* addLegacyInventoryPaths;
      yield* createYardPageContexts;
      yield* createNativeYardDirectory;
      yield* createReconciliations;
      yield* createCrawlerPublication;
      yield* createVehicleObservation;
      yield* createSourceCensus;
      yield* createAcceptedCensusBaseline;
      yield* createSearchVisibility;
      yield* createAuth;
      yield* createAlertPreferences;
      yield* createAlertHandoff;
      yield* createAlertInbox;
      yield* createIngestionSourceDay;
      yield* addIngestionSourceDayFailedAttempts;
      yield* createSourcePause;
      yield* addPublicationClock;
      yield* allowSameDayOperatorRepublish;
      yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
        VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;
      yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
        VALUES(true, repeat('0', 64), 1, 0, 0, 0)`;

      const clock = yield* TestClock.make();
      const day1 = "2026-12-24";
      const day2 = "2026-12-25";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const day2Ms = Date.parse(`${day2}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      // Seed two URG yards: fitz (200 cars, healthy sibling) and lentini-port-murray (350 cars: 238 Civic + 112 Equinox = 32% unreadable on Day 2).
      const fitzCars = Array.from({ length: 200 }, (_, i) =>
        makeUrgCar("fitz", i + 1, {
          make: "Honda",
          model: "Civic",
          detailsUrl: `https://fitz.example.com/parts/HONDA/CIVIC/F${i + 1}/2018`,
          availableDate: arrivalIso,
        }),
      );

      const lentiniCivics = Array.from({ length: 238 }, (_, i) =>
        makeUrgCar("lentini-port-murray", i + 1, {
          make: "Honda",
          model: "Civic",
          detailsUrl: `https://lentini.example.com/parts/HONDA/CIVIC/L${i + 1}/2018`,
          availableDate: arrivalIso,
        }),
      );

      const lentiniEquinoxes = Array.from({ length: 112 }, (_, i) =>
        makeUrgCar("lentini-port-murray", 1000 + i + 1, {
          make: "Chevrolet",
          model: "Equinox",
          detailsUrl: `https://lentini.example.com/parts/CHEVROLET/EQUINOX/L${1000 + i + 1}/2018`,
          availableDate: arrivalIso,
        }),
      );

      yield* seedSourceCensusBaseline({
        source: "urgiis",
        runId: "urg-over30-seed",
        publishedAt: day1Ms - 86_400_000,
        accepted: 550,
        sha256: "d".repeat(64),
        yards: [
          { code: "fitz", accepted: 200 },
          { code: "lentini-port-murray", accepted: 350 },
        ],
      });

      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "urgiis",
        day: day1,
        runId: "urg-over30-d1",
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "urgiis",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 550,
              processed: 550,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...fitzCars, ...lentiniCivics, ...lentiniEquinoxes],
              yards: [makeUrgYard("fitz"), makeUrgYard("lentini-port-murray")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");

      yield* sql`UPDATE inventory.source_census
        SET receipt = jsonb_set(receipt, '{committedAt}', to_jsonb(${day1Ms + 1_000}::bigint))
        WHERE source = 'urgiis' AND day = ${day1}::date`;

      // Day 2: lentini-port-murray has 112/350 = 32% kept (>30% cap) -> ONLY it is preserved, while fitz publishes cleanly.
      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const diagnosticsCaptured: Array<{
        readonly yardIssues: readonly {
          readonly code: string;
          readonly disposition: string;
          readonly reason: string;
        }[];
      }> = [];

      const wrappedRunner = wrapUrgiisChunkRunner(
        {
          runChunk: () =>
            Effect.succeed({
              source: "urgiis",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 438,
              processed: 438,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...fitzCars, ...lentiniCivics],
              yards: [makeUrgYard("fitz"), makeUrgYard("lentini-port-murray")],
              preservedModels: [
                {
                  code: "lentini-port-murray",
                  unreadableModels: ["CHEVROLET/EQUINOX"],
                  readModels: [{ make: "HONDA", model: "CIVIC" }],
                },
              ],
              observedVins: [],
              errors: [],
            }),
        },
        (specs) =>
          resolveUrgiisKeptYards(specs).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      );

      const d2 = yield* runSourceDailyIngestion({
        source: "urgiis",
        day: day2,
        runId: "urg-over30-d2",
        runner: wrappedRunner,
        onDiagnostics: (diag) =>
          Effect.sync(() => {
            diagnosticsCaptured.push({ yardIssues: diag.yardIssues });
          }),
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2.status).toBe("published");

      const publishedYards = yield* sql<{
        code: string;
        disposition: string;
        accepted: number;
        observed: number;
      }>`SELECT code, disposition, accepted, observed
        FROM inventory.source_census_published_yard
        WHERE source = 'urgiis' AND day = ${day2}::date
        ORDER BY code`;

      expect(publishedYards).toEqual([
        { code: "fitz", disposition: "accepted", accepted: 200, observed: 200 },
        { code: "lentini-port-murray", disposition: "preserved", accepted: 0, observed: 0 },
      ]);

      const [lentiniLive] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle
        WHERE source = 'urgiis' AND location_code = 'lentini-port-murray' AND missing_since_at IS NULL`;

      expect(lentiniLive?.n).toBe(350);
      expect(diagnosticsCaptured.flatMap((d) => d.yardIssues)).toEqual([
        expect.objectContaining({
          code: "lentini-port-murray",
          disposition: "preserved",
          reason: expect.stringContaining("limit 30%"),
        }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
