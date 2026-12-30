import { PgliteClient } from "@effect/sql-pglite";
import {
  effectiveLastSeenAt,
  effectiveLastSeenAtSql,
} from "@junkyard-index/inventory/effective-last-seen";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { DAY_MS } from "@junkyard-index/inventory/yard-freshness";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createVehicleMatch } from "@junkyard-index/search/vehicle-match";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { eligibleKeptVinsByYard } from "../publication/baseline.ts";
import { reconcileYardInventory } from "../publication/reconcile-yard.ts";
import { reconcileCensusYards } from "../publication/yard-pages.ts";
import { readPublicYardFeed } from "../public-yard-feed/response.ts";
import { projectSearchRows } from "../search/publish.ts";
import { createSitePages } from "../site-snapshots/pages.ts";
import { refreshSite } from "../site-snapshots/refresh.ts";
import { createYardPageMemory, readYardPage } from "../yard-response.ts";
import { memorySnapshotStore } from "../yard-snapshots/memory-store.ts";
import { syncYardSnapshots } from "../yard-snapshots/sync.ts";
import { addMakeBoard, addMakeCatalog, createCarCatalog } from "./car-catalog.ts";
import { createCrawlerPublication } from "./crawler-publication.ts";
import { addLegacyInventoryPaths, createDirectorySitemaps } from "./directory-sitemap.ts";
import { createInventory } from "./inventory.ts";
import { addModelCatalog } from "./model-catalog.ts";
import { createModelDocuments } from "./model-documents.ts";
import { createNativeYardDirectory } from "./native-yard-directory.ts";
import { addPublicationClock } from "./publication-clock.ts";
import { createSearchVisibility } from "./search-visibility.ts";
import { addVehicleSpecFilters } from "./search-vehicle-specs.ts";
import { createSearch } from "./search.ts";
import { createSourceCensus } from "./source-census.ts";
import { createSourcePause } from "./source-pause.ts";
import { createVehicleObservation } from "./vehicle-observation.ts";
import { createAuth } from "./auth.ts";
import { createBountyBoard } from "./bounty-board.ts";
import { addYardLastSeenAt } from "./yard-last-seen-at.ts";
import { createYardPageContexts } from "./yard-page-context.ts";
import { createYardPathRedirect } from "./yard-path-redirect.ts";

const DAY_20 = Math.trunc(Date.now()) - 3_600_000;
const DAY_1 = DAY_20 - 19 * DAY_MS;
const DAY_2 = DAY_1 + DAY_MS;
const DAY_7 = DAY_1 + 6 * DAY_MS;
const DAY_8 = DAY_1 + 7 * DAY_MS;
const DAY_10 = DAY_1 + 9 * DAY_MS;
const DAY_11 = DAY_1 + 10 * DAY_MS;

const CLOCK_GUARD_MESSAGE =
  "A newer observation already owns part of this census. Reconcile the commit claim before publishing.";

const setupBaseBeforeMigration75 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createSearch;
  yield* addVehicleSpecFilters;
  yield* addPackedSearchCards;
  yield* createYardPoints;
  yield* createVehicleMatch;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createCarCatalog;
  yield* addMakeBoard;
  yield* addMakeCatalog;
  yield* addModelCatalog;
  yield* createModelDocuments;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createSourcePause;
  yield* createVehicleObservation;
  yield* createYardPageContexts;
  yield* createNativeYardDirectory;
  yield* createYardPathRedirect;
  yield* createAuth;
  yield* createBountyBoard;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES (true, repeat('0', 64), 12, 0, 0, 0)`;
});

const insertVehicle = (params: {
  readonly vin: string;
  readonly source: string;
  readonly locationCode: string;
  readonly year?: number;
  readonly make?: string;
  readonly model?: string;
  readonly stockNumber?: string | null;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly missingSinceAt?: number | null;
  readonly keptLastSeenAt?: number | null;
  readonly includeKeptColumn?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const year = params.year ?? 2019;
    const make = params.make ?? "Ford";
    const model = params.model ?? "Focus";
    const stock = params.stockNumber ?? null;
    const missing = params.missingSinceAt ?? null;

    if (params.includeKeptColumn === false) {
      yield* sql`INSERT INTO inventory.vehicle (
        vin, source, year, make, model, stock_number, location_code, location_name,
        location_city, state, state_abbr, lat, lng, first_seen_at, last_seen_at,
        missing_since_at, missing_run_count, first_sighting
      ) VALUES (
        ${params.vin}, ${params.source}, ${year}, ${make}, ${model}, ${stock},
        ${params.locationCode}, 'Test Yard', 'Madison', 'Wisconsin', 'WI', 43.07, -89.4,
        ${params.firstSeenAt}, ${params.lastSeenAt}, ${missing}, ${missing === null ? 0 : 1},
        'arrival'
      )`;

      return;
    }

    yield* sql`INSERT INTO inventory.vehicle (
      vin, source, year, make, model, stock_number, location_code, location_name,
      location_city, state, state_abbr, lat, lng, first_seen_at, last_seen_at,
      missing_since_at, missing_run_count, kept_last_seen_at, first_sighting
    ) VALUES (
      ${params.vin}, ${params.source}, ${year}, ${make}, ${model}, ${stock},
      ${params.locationCode}, 'Test Yard', 'Madison', 'Wisconsin', 'WI', 43.07, -89.4,
      ${params.firstSeenAt}, ${params.lastSeenAt}, ${missing}, ${missing === null ? 0 : 1},
      ${params.keptLastSeenAt ?? null}, 'arrival'
    )`;
  });

const makeAeroYard = (code: string) => ({
  source: "aero" as const,
  code,
  name: "Aero Chicago",
  operator: null,
  address: null,
  city: "Chicago",
  state: "IL",
  postalCode: null,
  lat: 41.88,
  lng: -87.63,
  websiteUrl: null,
  phone: null,
  email: null,
});

const makeAeroListing = (vin: string, locationCode = "chicago") => ({
  vin,
  source: "aero" as const,
  year: 2019,
  make: "Ford",
  model: "Focus",
  color: null,
  stockNumber: null,
  imageUrl: null,
  availableDate: null,
  locationCode,
  locationName: "Test Yard",
  locationCity: "Madison",
  state: "Wisconsin",
  stateAbbr: "WI",
  lat: 43.07,
  lng: -89.4,
  section: null,
  row: null,
  space: null,
  detailsUrl: null,
  partsUrl: null,
  pricesUrl: null,
  engine: null,
  trim: null,
  transmission: null,
});

const YardPageJson = Schema.Struct({
  title: Schema.String,
  html: Schema.String,
});

const PublicFeedJson = Schema.Struct({
  vehicles: Schema.Array(Schema.Struct({ vin: Schema.NullOr(Schema.String) })),
});

test("migration 75 is instant metadata-only DDL with null defaults, zero rewrite, and idempotent replay", async () => {
  const synthFresh = VehicleKey.format({
    source: "urgiis",
    yard: "norbs",
    yardId: "STKFRESH",
    gen: 1,
  });

  const synthKept = VehicleKey.format({
    source: "urgiis",
    yard: "norbs",
    yardId: "STKKEPT",
    gen: 1,
  });

  if (synthFresh === null || synthKept === null)
    throw new Error("Expected valid synthetic vehicle keys.");

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupBaseBeforeMigration75;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at) VALUES
        ('urgiis', 'norbs', 'Norbs Auto', 'Denmark', 'WI', ${DAY_10}),
        ('alsauto', 'main', 'Als Auto', 'Madison', 'WI', ${DAY_10})`;

      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at) VALUES
        ('urgiis', 'norbs', '2026-12-10', ${DAY_10 - 1_000}, repeat('a', 64), 4, 4, ${DAY_10})`;

      yield* insertVehicle({
        vin: "1FA6P8CF5H5000001",
        source: "urgiis",
        locationCode: "norbs",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_10,
        includeKeptColumn: false,
      });
      yield* insertVehicle({
        vin: "1FA6P8CF5H5000002",
        source: "urgiis",
        locationCode: "norbs",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_2,
        includeKeptColumn: false,
      });
      yield* insertVehicle({
        vin: "1FA6P8CF5H5000003",
        source: "urgiis",
        locationCode: "norbs",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_7,
        missingSinceAt: DAY_8,
        includeKeptColumn: false,
      });
      yield* insertVehicle({
        vin: synthFresh,
        source: "urgiis",
        locationCode: "norbs",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_10,
        includeKeptColumn: false,
      });
      yield* insertVehicle({
        vin: synthKept,
        source: "urgiis",
        locationCode: "norbs",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_2,
        includeKeptColumn: false,
      });
      yield* insertVehicle({
        vin: "1FA6P8CF5H5000004",
        source: "alsauto",
        locationCode: "main",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_2,
        includeKeptColumn: false,
      });

      const relfilesBefore = yield* sql<{ relname: string; relfilenode: string }>`
        SELECT c.relname, c.relfilenode::text AS relfilenode
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'inventory' AND c.relname IN ('yard', 'vehicle')
        ORDER BY c.relname
      `;

      const started = performance.now();
      yield* addYardLastSeenAt;
      const elapsedMs = performance.now() - started;
      expect(elapsedMs).toBeLessThan(1_000);

      // Zero table rewrite: relfilenodes are identical before and after DDL.
      const relfilesAfter = yield* sql<{ relname: string; relfilenode: string }>`
        SELECT c.relname, c.relfilenode::text AS relfilenode
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'inventory' AND c.relname IN ('yard', 'vehicle')
        ORDER BY c.relname
      `;

      expect(relfilesAfter).toEqual(relfilesBefore);

      // Both columns exist as nullable bigint and no unused kept index is created.
      const addedColumns = yield* sql<{
        table_name: string;
        column_name: string;
        data_type: string;
        is_nullable: string;
      }>`
        SELECT table_name, column_name, data_type, is_nullable
        FROM information_schema.columns
        WHERE table_schema = 'inventory'
          AND ((table_name = 'yard' AND column_name = 'last_seen_at')
            OR (table_name = 'vehicle' AND column_name = 'kept_last_seen_at'))
        ORDER BY table_name, column_name
      `;

      expect(addedColumns).toEqual([
        {
          table_name: "vehicle",
          column_name: "kept_last_seen_at",
          data_type: "bigint",
          is_nullable: "YES",
        },
        {
          table_name: "yard",
          column_name: "last_seen_at",
          data_type: "bigint",
          is_nullable: "YES",
        },
      ]);

      const unusedIndexes = yield* sql<{ indexname: string }>`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = 'inventory' AND tablename = 'vehicle'
          AND indexname = 'vehicle_kept_last_seen_idx'
      `;

      expect(unusedIndexes).toEqual([]);

      // Both columns start NULL (zero in-migration backfill), and readers fall back to v.last_seen_at.
      const yardsAfterMigration = yield* sql<{
        source: string;
        code: string;
        last_seen_at: number | null;
      }>`
        SELECT source, code, last_seen_at::float8 AS last_seen_at
        FROM inventory.yard ORDER BY source, code
      `;

      expect(yardsAfterMigration).toEqual([
        { source: "alsauto", code: "main", last_seen_at: null },
        { source: "urgiis", code: "norbs", last_seen_at: null },
      ]);

      const vehiclesAfterMigration = yield* sql<{
        vin: string;
        last_seen_at: number;
        kept_last_seen_at: number | null;
        missing_since_at: number | null;
        yard_last_seen_at: number | null;
        effective: number;
      }>`
        SELECT v.vin,
          v.last_seen_at::float8 AS last_seen_at,
          v.kept_last_seen_at::float8 AS kept_last_seen_at,
          v.missing_since_at::float8 AS missing_since_at,
          y.last_seen_at::float8 AS yard_last_seen_at,
          (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective
        FROM inventory.vehicle v
        JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
        ORDER BY v.vin
      `;

      for (const row of vehiclesAfterMigration) {
        expect(row.kept_last_seen_at).toBeNull();
        expect(row.yard_last_seen_at).toBeNull();
        expect(row.effective).toBe(row.last_seen_at);
        expect(
          effectiveLastSeenAt({
            vehicleLastSeenAt: row.last_seen_at,
            keptLastSeenAt: row.kept_last_seen_at,
            missingSinceAt: row.missing_since_at,
            yardLastSeenAt: row.yard_last_seen_at,
          }),
        ).toBe(row.effective);
      }

      // Once PR 2 writers populate y.last_seen_at and v.kept_last_seen_at, readers honor them.
      yield* sql`UPDATE inventory.yard SET last_seen_at = ${DAY_11} WHERE source = 'urgiis' AND code = 'norbs'`;
      yield* sql`UPDATE inventory.vehicle SET kept_last_seen_at = ${DAY_2}
        WHERE vin IN ('1FA6P8CF5H5000002', ${synthKept})`;

      const populatedRows = yield* sql<{
        vin: string;
        last_seen_at: number;
        kept_last_seen_at: number | null;
        missing_since_at: number | null;
        yard_last_seen_at: number | null;
        effective: number;
      }>`
        SELECT v.vin,
          v.last_seen_at::float8 AS last_seen_at,
          v.kept_last_seen_at::float8 AS kept_last_seen_at,
          v.missing_since_at::float8 AS missing_since_at,
          y.last_seen_at::float8 AS yard_last_seen_at,
          (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective
        FROM inventory.vehicle v
        JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
        ORDER BY v.vin
      `;

      const byVin = new Map(populatedRows.map((row) => [row.vin, row]));

      expect(byVin.get("1FA6P8CF5H5000001")?.effective).toBe(DAY_11);
      expect(byVin.get("1FA6P8CF5H5000002")?.effective).toBe(DAY_2);
      expect(byVin.get("1FA6P8CF5H5000003")?.effective).toBe(DAY_7);
      expect(byVin.get(synthFresh)?.effective).toBe(DAY_11);
      expect(byVin.get(synthKept)?.effective).toBe(DAY_2);
      expect(byVin.get("1FA6P8CF5H5000004")?.effective).toBe(DAY_2);

      for (const row of populatedRows) {
        expect(
          effectiveLastSeenAt({
            vehicleLastSeenAt: row.last_seen_at,
            keptLastSeenAt: row.kept_last_seen_at,
            missingSinceAt: row.missing_since_at,
            yardLastSeenAt: row.yard_last_seen_at,
          }),
        ).toBe(row.effective);
      }

      // Simulate an older Worker bumping v.last_seen_at without clearing stale kept_last_seen_at:
      // GREATEST(v.last_seen_at, v.kept_last_seen_at) ensures the newer timestamp wins.
      yield* sql`UPDATE inventory.vehicle SET last_seen_at = ${DAY_20}
        WHERE vin = '1FA6P8CF5H5000002'`;

      const [olderWorkerRow] = yield* sql<{
        last_seen_at: number;
        kept_last_seen_at: number | null;
        effective: number;
      }>`
        SELECT v.last_seen_at::float8 AS last_seen_at,
          v.kept_last_seen_at::float8 AS kept_last_seen_at,
          (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective
        FROM inventory.vehicle v
        JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
        WHERE v.vin = '1FA6P8CF5H5000002'
      `;

      expect(olderWorkerRow).toEqual({
        last_seen_at: DAY_20,
        kept_last_seen_at: DAY_2,
        effective: DAY_20,
      });
      expect(
        effectiveLastSeenAt({
          vehicleLastSeenAt: DAY_20,
          keptLastSeenAt: DAY_2,
          missingSinceAt: null,
          yardLastSeenAt: DAY_11,
        }),
      ).toBe(DAY_20);

      // Replaying migration 75 is idempotent and preserves populated values without rewriting tables.
      yield* addYardLastSeenAt;

      const [replayedYard] = yield* sql<{ last_seen_at: number | null }>`
        SELECT last_seen_at::float8 AS last_seen_at FROM inventory.yard
        WHERE source = 'urgiis' AND code = 'norbs'
      `;

      const [replayedFresh] = yield* sql<{ kept_last_seen_at: number | null; effective: number }>`
        SELECT v.kept_last_seen_at::float8 AS kept_last_seen_at,
          (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective
        FROM inventory.vehicle v
        JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
        WHERE v.vin = '1FA6P8CF5H5000001'
      `;

      expect(replayedYard?.last_seen_at).toBe(DAY_11);
      expect(replayedFresh).toEqual({ kept_last_seen_at: null, effective: DAY_11 });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("all updated readers evaluate canonical effective last_seen_at across fresh, kept, stale-kept, missing, non-census, and returning cars", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupBaseBeforeMigration75;
      yield* addYardLastSeenAt;

      const freshVin = "1FA6P8CF5H5100001";
      const keptVin = "1FA6P8CF5H5100002";
      const expiredKeptVin = "1FA6P8CF5H5100003";
      const missingVin = "1FA6P8CF5H5100004";
      const nonCensusVin = "1FA6P8CF5H5100005";
      const returningVin = "1FA6P8CF5H5100006";
      const staleKeptNewerLastSeenVin = "1FA6P8CF5H5100007";

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at, last_seen_at) VALUES
        ('aero', 'chicago', 'Aero Chicago', 'Chicago', 'IL', ${DAY_20}, ${DAY_20}),
        ('alsauto', 'main', 'Als Auto', 'Madison', 'WI', ${DAY_20}, NULL)`;

      // 1. Fresh car with old v.last_seen_at (DAY_1) inheriting fresh y.last_seen_at (DAY_20).
      yield* insertVehicle({
        vin: freshVin,
        source: "aero",
        locationCode: "chicago",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_1,
      });

      // 2. Kept car (within 14d limit at DAY_20: DAY_10 is 10d old).
      yield* insertVehicle({
        vin: keptVin,
        source: "aero",
        locationCode: "chicago",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_10,
        keptLastSeenAt: DAY_10,
      });

      // 2b. Expired kept car (>14d old at DAY_20: DAY_2 is 18d old) despite fresh yard.
      yield* insertVehicle({
        vin: expiredKeptVin,
        source: "aero",
        locationCode: "chicago",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_2,
        keptLastSeenAt: DAY_2,
      });

      // 2c. Older Worker updated v.last_seen_at to DAY_20 without clearing stale kept_last_seen_at (DAY_2):
      // GREATEST(v.last_seen_at, v.kept_last_seen_at) must resolve to DAY_20.
      yield* insertVehicle({
        vin: staleKeptNewerLastSeenVin,
        source: "aero",
        locationCode: "chicago",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_20,
        keptLastSeenAt: DAY_2,
      });

      // 3. Missing car preserving v.last_seen_at (DAY_7) despite fresh y.last_seen_at (DAY_20).
      yield* insertVehicle({
        vin: missingVin,
        source: "aero",
        locationCode: "chicago",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_7,
        missingSinceAt: DAY_8,
      });

      // 4. Non-census yard car (y.last_seen_at IS NULL) falling back to v.last_seen_at (DAY_2).
      yield* insertVehicle({
        vin: nonCensusVin,
        source: "alsauto",
        locationCode: "main",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_2,
      });

      // 5. Returning car: starts kept at DAY_2, then gets re-observed via reconcileYardInventory at DAY_20.
      yield* insertVehicle({
        vin: returningVin,
        source: "aero",
        locationCode: "chicago",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_2,
        keptLastSeenAt: DAY_2,
      });

      yield* projectSearchRows(sql`inventory.vehicle v`);

      // --- Reader A: eligibleKeptVinsByYard ---
      const aeroEligible = yield* eligibleKeptVinsByYard(
        "aero",
        [
          {
            code: "chicago",
            vehicles: [
              { vin: freshVin, reason: "kept" },
              { vin: keptVin, reason: "kept" },
              { vin: expiredKeptVin, reason: "kept" },
              { vin: staleKeptNewerLastSeenVin, reason: "kept" },
              { vin: missingVin, reason: "kept" },
            ],
          },
        ],
        DAY_20,
        new Set(),
      );

      expect([...(aeroEligible.get("chicago") ?? [])].sort()).toEqual(
        [freshVin, keptVin, staleKeptNewerLastSeenVin].sort(),
      );

      const nonCensusEligible = yield* eligibleKeptVinsByYard(
        "alsauto",
        [{ code: "main", vehicles: [{ vin: nonCensusVin, reason: "kept" }] }],
        DAY_20,
        new Set(),
      );

      // alsauto is full-service (30d limit), so DAY_2 at DAY_20 (18d old) is still eligible;
      // at DAY_2 + 31d it must expire because y.last_seen_at IS NULL falls back to v.last_seen_at.
      expect([...(nonCensusEligible.get("main") ?? [])]).toEqual([nonCensusVin]);

      const nonCensusExpired = yield* eligibleKeptVinsByYard(
        "alsauto",
        [{ code: "main", vehicles: [{ vin: nonCensusVin, reason: "kept" }] }],
        DAY_2 + 31 * DAY_MS,
        new Set(),
      );

      expect(nonCensusExpired.size).toBe(0);

      // --- Reader B: reconcileYardInventory clock guard + returning upsert clears kept_last_seen_at ---
      const aeroYard = makeAeroYard("chicago");

      // Claim at DAY_11 (< y.last_seen_at = DAY_20) MUST be rejected because freshVin's effective_last_seen_at is DAY_20.
      const staleClockResult = yield* sql
        .withTransaction(
          reconcileYardInventory(
            {
              yards: [aeroYard],
              vehicles: [makeAeroListing(freshVin)],
              observedVins: [freshVin],
              preservedVins: new Set([
                keptVin,
                expiredKeptVin,
                staleKeptNewerLastSeenVin,
                returningVin,
              ]),
            },
            DAY_11,
            { source: "aero", code: "chicago", keepsOwner: () => false },
          ),
        )
        .pipe(Effect.result);

      expect(Result.isFailure(staleClockResult)).toBe(true);

      if (Result.isFailure(staleClockResult)) {
        expect(staleClockResult.failure._tag).toBe("RejectedPublication");
        expect(staleClockResult.failure.message).toBe(CLOCK_GUARD_MESSAGE);
      }

      // Re-observing returningVin at DAY_20 clears kept_last_seen_at = NULL while preserved cars stay untouched.
      yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [aeroYard],
            vehicles: [makeAeroListing(freshVin), makeAeroListing(returningVin)],
            observedVins: [freshVin, returningVin],
            preservedVins: new Set([keptVin, expiredKeptVin, staleKeptNewerLastSeenVin]),
          },
          DAY_20,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      const [returnedRow] = yield* sql<{
        last_seen_at: number;
        kept_last_seen_at: number | null;
      }>`SELECT last_seen_at::float8 AS last_seen_at, kept_last_seen_at::float8 AS kept_last_seen_at
        FROM inventory.vehicle WHERE vin = ${returningVin}`;

      expect(returnedRow).toEqual({ last_seen_at: DAY_20, kept_last_seen_at: null });

      // Reset freshVin.last_seen_at back to DAY_1 to exercise PR 2 reader behavior (y.last_seen_at = DAY_20 > v.last_seen_at = DAY_1).
      yield* sql`UPDATE inventory.vehicle SET last_seen_at = ${DAY_1} WHERE vin = ${freshVin}`;

      // --- Reader C/D: syncYardSnapshots + refreshSite model pages + readYardPage & Reader E: readPublicYardFeed ---
      const sha = "c".repeat(64);

      const taxonomy = [
        { name: "Ford", slug: "ford", key: "FORD", models: [{ name: "Focus", slug: "focus" }] },
      ];

      const directoryInputs = [
        {
          source: "aero" as const,
          code: "chicago",
          name: "Aero Chicago",
          city: "Chicago",
          state: "IL",
          lat: 41.88,
          lng: -87.63,
          count: 5,
          inventoryUrl: null,
          publishedAt: DAY_20,
          departedAt: null,
          metadata: null,
          check: { at: DAY_20, lastArrivalAt: DAY_20 },
        },
        {
          source: "alsauto" as const,
          code: "main",
          name: "Als Auto",
          city: "Madison",
          state: "WI",
          lat: 43.07,
          lng: -89.4,
          count: 1,
          inventoryUrl: null,
          publishedAt: DAY_20,
          departedAt: null,
          metadata: null,
          check: { at: DAY_20, lastArrivalAt: DAY_20 },
        },
      ];

      yield* sql`INSERT INTO inventory.search_visibility(singleton, captured_at, owner_hidden, publications)
        VALUES (true, ${DAY_20}, '[]'::jsonb, ${JSON.stringify([
          { source: "aero", publishedAt: DAY_20 },
          { source: "alsauto", publishedAt: DAY_20 },
        ])}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard_page_publication(singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${DAY_20}, 2, ${JSON.stringify(taxonomy)}::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_directory(singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, ${JSON.stringify(directoryInputs)}::jsonb, ${DAY_20}, ${JSON.stringify(taxonomy)}::jsonb, '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.car_sitemap(singleton, paths, last_published_at, captured_at,
          projection_sequence, capture_sha256, make_catalog)
        VALUES (true, ARRAY['/cars/ford'], ${DAY_20}, ${DAY_20}, 1, ${sha}, '{"pages":[],"routes":{},"history":[]}')`;

      yield* sql`INSERT INTO inventory.model_publication VALUES (true, ${DAY_20}, 1, '{"makes":[],"retired":{}}'::jsonb)`;

      const [aeroContext, alsautoContext] = YardContext.contexts(directoryInputs, {
        capturedAt: DAY_20,
        publications: [
          { source: "aero", publishedAt: DAY_20 },
          { source: "alsauto", publishedAt: DAY_20 },
        ],
        ownerHidden: [],
      });

      if (!aeroContext || !alsautoContext) throw new Error("Expected seeded yard contexts.");

      yield* sql`INSERT INTO inventory.native_yard_context(path, source, code, context) VALUES
        (${aeroContext.yard.path.href}, 'aero', 'chicago', ${JSON.stringify(aeroContext)}::jsonb),
        (${alsautoContext.yard.path.href}, 'alsauto', 'main', ${JSON.stringify(alsautoContext)}::jsonb)`;

      const { store } = memorySnapshotStore();
      const synced = yield* syncYardSnapshots(store);
      expect(synced).toEqual({ status: "published", yards: 2, stuck: [] });

      // Site snapshots model page (/cars/ford/focus) inherits effective last_seen_at from yard snapshots.
      const siteBuilt = yield* refreshSite(store, { refresh: "release", release: 1 });
      expect(siteBuilt).toMatchObject({ status: "published", fellBack: [], leftOut: [] });

      const modelAnswer = yield* createSitePages().answer(store, "/cars/ford/focus");
      expect(modelAnswer?.kind).toBe("page");

      if (modelAnswer?.kind === "page" && modelAnswer.page.kind === "model") {
        const arrivalByVin = new Map(
          modelAnswer.page.page.arrivals.map((item) => [item.vin, item.last_seen_at]),
        );

        expect(arrivalByVin.get(freshVin)).toBe(DAY_20);
        expect(arrivalByVin.get(keptVin)).toBe(DAY_10);
        expect(arrivalByVin.get(expiredKeptVin)).toBe(DAY_2);
        expect(arrivalByVin.get(staleKeptNewerLastSeenVin)).toBe(DAY_20);
        expect(arrivalByVin.get(nonCensusVin)).toBe(DAY_2);
        expect(arrivalByVin.get(returningVin)).toBe(DAY_20);
        expect(arrivalByVin.has(missingVin)).toBe(false);
      } else {
        throw new Error("Expected /cars/ford/focus model snapshot page.");
      }

      const pageMemory = createYardPageMemory();

      // Check expected labels dynamically using UTC month/day formatting so the test is date-independent.
      const fmtLabel = (ms: number) =>
        `Last checked ${new Intl.DateTimeFormat("en-US", {
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }).format(new Date(ms))}`;

      const aeroRoute = YardDetailRoute.parse(aeroContext.yard.path.href);
      expect(aeroRoute).not.toBeNull();

      if (aeroRoute) {
        const response = yield* readYardPage(
          store,
          aeroContext.yard.path.href,
          aeroRoute,
          "canonical",
          pageMemory,
        );

        const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(YardPageJson))(
          yield* Effect.tryPromise(() => HttpServerResponse.toWeb(response).text()),
        );

        // Kept cars show their frozen dates; fresh/returning/stale-kept-with-newer-last-seen cars show no stale label.
        expect(body.html).toContain(fmtLabel(DAY_10));
        expect(body.html).toContain(fmtLabel(DAY_2));
        expect(body.html).not.toContain(fmtLabel(DAY_1));
        expect(body.html.match(/Last checked/gu)).toHaveLength(2);
      }

      const alsRoute = YardDetailRoute.parse(alsautoContext.yard.path.href);
      expect(alsRoute).not.toBeNull();

      if (alsRoute) {
        const response = yield* readYardPage(
          store,
          alsautoContext.yard.path.href,
          alsRoute,
          "canonical",
          pageMemory,
        );

        const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(YardPageJson))(
          yield* Effect.tryPromise(() => HttpServerResponse.toWeb(response).text()),
        );

        // Non-census yard (y.last_seen_at IS NULL) falls back to v.last_seen_at (DAY_2).
        expect(body.html).toContain(fmtLabel(DAY_2));
        expect(body.html.match(/Last checked/gu)).toHaveLength(1);
      }

      // Public yard feed year_desc tie-breaker sorts freshVin (effective DAY_20 despite v.last_seen_at DAY_1),
      // returningVin (DAY_20), and staleKeptNewerLastSeenVin (GREATEST(DAY_20, DAY_2) = DAY_20) ahead of
      // keptVin (DAY_10) and expiredKeptVin (DAY_2).
      const feedResponse = yield* readPublicYardFeed(
        aeroContext.yard.path.slug,
        new URLSearchParams("sort=year_desc"),
      );

      const feedBody = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PublicFeedJson))(
        yield* Effect.tryPromise(() => HttpServerResponse.toWeb(feedResponse).text()),
      );

      const feedVins = feedBody.vehicles.map((v) => v.vin);
      expect(feedVins.indexOf(freshVin)).toBeLessThan(feedVins.indexOf(keptVin));
      expect(feedVins.indexOf(returningVin)).toBeLessThan(feedVins.indexOf(keptVin));
      expect(feedVins.indexOf(staleKeptNewerLastSeenVin)).toBeLessThan(feedVins.indexOf(keptVin));
      expect(feedVins.indexOf(keptVin)).toBeLessThan(feedVins.indexOf(expiredKeptVin));
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("reconcile heartbeat and missing writes clear kept_last_seen_at and promotion clock guard returns SourceCensusConflict", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupBaseBeforeMigration75;
      yield* addYardLastSeenAt;

      const aeroYard = makeAeroYard("chicago");
      const heartbeatVin = "1FA6P8CF5H5400001";
      const missingKeptVin = "1FA6P8CF5H5400002";
      const missingRollbackVin = "1FA6P8CF5H5400004";

      // Seed vehicles through reconcileYardInventory at DAY_2 so stored fields match makeAeroListing exactly.
      yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [aeroYard],
            vehicles: [
              makeAeroListing(heartbeatVin),
              makeAeroListing(missingKeptVin),
              makeAeroListing(missingRollbackVin),
            ],
            observedVins: [heartbeatVin, missingKeptVin, missingRollbackVin],
          },
          DAY_2,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      // Simulate post-PR2 state before a rollback to PR1:
      // - yard.last_seen_at advanced to DAY_10 while live missingRollbackVin kept v.last_seen_at = DAY_2.
      // - heartbeatVin and missingKeptVin have kept_last_seen_at = DAY_2.
      yield* sql`UPDATE inventory.yard SET last_seen_at = ${DAY_10}
        WHERE source = 'aero' AND code = 'chicago'`;
      yield* sql`UPDATE inventory.vehicle SET kept_last_seen_at = ${DAY_2}
        WHERE vin IN (${heartbeatVin}, ${missingKeptVin})`;

      // Reconcile at DAY_20 with unchanged heartbeatVin and omitted missingKeptVin + missingRollbackVin:
      // - heartbeatVin MUST take the change.heartbeat SQL branch (upserted === 0) and clear kept_last_seen_at.
      // - missingKeptVin MUST freeze its kept date (DAY_2) and clear kept_last_seen_at.
      // - missingRollbackVin MUST stamp effective last_seen_at (DAY_10 from yard.last_seen_at) on departure.
      const reconcileResult = yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [aeroYard],
            vehicles: [makeAeroListing(heartbeatVin)],
            observedVins: [heartbeatVin],
          },
          DAY_20,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      expect(reconcileResult.upserted).toBe(0);
      expect(reconcileResult.markedMissing).toBe(2);

      const [heartbeatRow] = yield* sql<{
        last_seen_at: number;
        kept_last_seen_at: number | null;
        missing_since_at: number | null;
      }>`SELECT last_seen_at::float8 AS last_seen_at,
          kept_last_seen_at::float8 AS kept_last_seen_at,
          missing_since_at::float8 AS missing_since_at
        FROM inventory.vehicle WHERE vin = ${heartbeatVin}`;

      expect(heartbeatRow).toEqual({
        last_seen_at: DAY_20,
        kept_last_seen_at: null,
        missing_since_at: null,
      });

      const [missingRow] = yield* sql<{
        last_seen_at: number;
        kept_last_seen_at: number | null;
        missing_since_at: number | null;
      }>`SELECT last_seen_at::float8 AS last_seen_at,
          kept_last_seen_at::float8 AS kept_last_seen_at,
          missing_since_at::float8 AS missing_since_at
        FROM inventory.vehicle WHERE vin = ${missingKeptVin}`;

      expect(missingRow).toEqual({
        last_seen_at: DAY_2,
        kept_last_seen_at: null,
        missing_since_at: DAY_20,
      });

      const [missingRollbackRow] = yield* sql<{
        last_seen_at: number;
        kept_last_seen_at: number | null;
        missing_since_at: number | null;
      }>`SELECT last_seen_at::float8 AS last_seen_at,
          kept_last_seen_at::float8 AS kept_last_seen_at,
          missing_since_at::float8 AS missing_since_at
        FROM inventory.vehicle WHERE vin = ${missingRollbackVin}`;

      expect(missingRollbackRow).toEqual({
        last_seen_at: DAY_10,
        kept_last_seen_at: null,
        missing_since_at: DAY_20,
      });

      // Promotion clock guard in planYardPromotions:
      // Dedicated yard whose ONLY vehicle is a synthetic row with old v.last_seen_at = DAY_1
      // but fresh y.last_seen_at = DAY_20. Reconciling a promotion at DAY_11 must fail with
      // SourceCensusConflict (from planYardPromotions), not RejectedPublication (from reconcileYardInventory).
      const promoYard = makeAeroYard("promo");

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at, last_seen_at)
        VALUES ('aero', 'promo', 'Aero Promo', 'Chicago', 'IL', ${DAY_20}, ${DAY_20})`;

      const synthVin = VehicleKey.format({
        source: "aero",
        yard: "promo",
        yardId: "PROMO1",
        gen: 1,
      });

      if (synthVin === null) throw new Error("Expected valid synthetic vehicle key.");

      const realPromoVin = "1FA6P8CF5H5400003";

      yield* insertVehicle({
        vin: synthVin,
        source: "aero",
        locationCode: "promo",
        stockNumber: "PROMO1",
        firstSeenAt: DAY_1,
        lastSeenAt: DAY_1,
      });

      const promoRunId = "40000000-0000-4000-8000-000000000002";

      const promoPlan = {
        source: "aero" as const,
        day: "2026-12-11" as const,
        runId: promoRunId,
        closureSha256: "d".repeat(64),
        startedAt: DAY_11 - 1_000,
        priorAccepted: 1,
        parts: ["d".repeat(64)] as const,
        yards: [
          { code: "promo", disposition: "accepted" as const, accepted: 1, observed: 1 },
        ] as const,
        expected: { raw: 1, processed: 1, rejected: 0, reportedDuplicates: 0, unique: 1 },
      };

      yield* sql`INSERT INTO inventory.source_census(source, day, run_id, closure_sha256, plan)
        VALUES ('aero', '2026-12-11', ${promoRunId}, ${"d".repeat(64)}, ${JSON.stringify(promoPlan)}::jsonb)`;
      yield* sql`INSERT INTO inventory.source_census_yard(source, day, run_id, code, ordinal, data)
        VALUES ('aero', '2026-12-11', ${promoRunId}, 'promo', 0, ${JSON.stringify(promoYard)}::jsonb)`;
      yield* sql`INSERT INTO inventory.source_census_vehicle(source, day, run_id, vin, code, ordinal, position, data)
        VALUES ('aero', '2026-12-11', ${promoRunId}, ${realPromoVin}, 'promo', 0, 0,
          ${JSON.stringify({ ...makeAeroListing(realPromoVin, "promo"), stockNumber: "PROMO1" })}::jsonb)`;
      yield* sql`INSERT INTO inventory.source_census_observation(source, day, run_id, vin, code)
        VALUES ('aero', '2026-12-11', ${promoRunId}, ${realPromoVin}, 'promo')`;

      const promoResult = yield* sql
        .withTransaction(reconcileCensusYards(promoPlan, DAY_11))
        .pipe(Effect.result);

      expect(Result.isFailure(promoResult)).toBe(true);

      if (Result.isFailure(promoResult)) {
        expect(promoResult.failure._tag).toBe("SourceCensusConflict");
        expect(promoResult.failure.message).toBe(CLOCK_GUARD_MESSAGE);
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
