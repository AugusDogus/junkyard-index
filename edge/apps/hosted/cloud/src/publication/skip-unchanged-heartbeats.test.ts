import { createHash } from "node:crypto";
import { PgliteClient } from "@effect/sql-pglite";
import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { DAY_MS } from "@junkyard-index/inventory/yard-freshness";
import { matchAlertInSnapshot } from "@junkyard-index/search/alert-match";
import { searchDashboard } from "@junkyard-index/search/dashboard";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createVehicleMatch } from "@junkyard-index/search/vehicle-match";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { createMcpRateLimiter } from "../mcp/rate-limit.ts";
import { handleMcpHttpRequest } from "../mcp/server.ts";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { addMakeBoard, addMakeCatalog, createCarCatalog } from "../migrations/car-catalog.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { addModelCatalog } from "../migrations/model-catalog.ts";
import { createModelDocuments } from "../migrations/model-documents.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { indexSearchFilters } from "../migrations/search-filters.ts";
import { indexSearchGeoPoint } from "../migrations/search-geo-point.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { createYardPathRedirect } from "../migrations/yard-path-redirect.ts";
import { readPublicYardFeed } from "../public-yard-feed/response.ts";
import { createSitePages } from "../site-snapshots/pages.ts";
import { refreshSite } from "../site-snapshots/refresh.ts";
import { createYardPageMemory, readYardPage } from "../yard-response.ts";
import { memorySnapshotStore } from "../yard-snapshots/memory-store.ts";
import { syncYardSnapshots } from "../yard-snapshots/sync.ts";
import { eligibleKeptVinsByYard } from "./baseline.ts";
import type {
  CensusIdentity,
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "./contracts.ts";
import { reconcileYardInventory } from "./reconcile-yard.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "./source.ts";
import { reconcileCensusYards } from "./yard-pages.ts";

const DAY_1 = Date.parse("2026-12-01T12:00:00Z");
const DAY_2 = DAY_1 + DAY_MS;
const DAY_3 = DAY_1 + 2 * DAY_MS;
const DAY_4 = DAY_1 + 3 * DAY_MS;
const DAY_5 = DAY_1 + 4 * DAY_MS;
const DAY_17 = DAY_1 + 16 * DAY_MS;

const AERO_YARD: CensusYard = {
  source: "aero",
  code: "chicago",
  name: "Aero Chicago",
  operator: "Aero",
  address: "100 Main St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  lat: 41.88,
  lng: -87.63,
  websiteUrl: "https://example.invalid/aero",
  phone: null,
  email: null,
};

const ROW52_YARD: CensusYard = {
  source: "row52",
  code: "oakland",
  name: "Pick-n-Pull Oakland",
  operator: "Pick-n-Pull",
  address: "200 Oak St",
  city: "Oakland",
  state: "CA",
  postalCode: "94601",
  lat: 37.8,
  lng: -122.27,
  websiteUrl: "https://example.invalid/row52",
  phone: null,
  email: null,
};

const makeVehicle = (vin: string, overrides: Partial<CensusVehicle> = {}): CensusVehicle => ({
  source: "aero",
  vin,
  year: 2019,
  make: "Ford",
  model: "Focus",
  color: "Silver",
  stockNumber: `STK-${vin.slice(-5)}`,
  imageUrl: "https://example.invalid/car.jpg",
  availableDate: "2026-12-01",
  locationCode: "chicago",
  locationName: "Aero Chicago",
  locationCity: "Chicago",
  state: "Illinois",
  stateAbbr: "IL",
  lat: 41.88,
  lng: -87.63,
  section: "Domestic",
  row: "A1",
  space: "12",
  detailsUrl: "https://example.invalid/details/1",
  partsUrl: "https://example.invalid/parts/1",
  pricesUrl: "https://example.invalid/prices/1",
  engine: "2.0L",
  trim: "SE",
  transmission: "Automatic",
  ...overrides,
});

const setupSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createSearch;
  yield* indexSearchFilters;
  yield* indexSearchGeoPoint;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* addPackedSearchCards;
  yield* createDefaultCountReceipt;
  yield* verifyFromYardPoints;
  yield* createYardPoints;
  yield* createVehicleMatch;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createCarCatalog;
  yield* addMakeBoard;
  yield* addMakeCatalog;
  yield* addModelCatalog;
  yield* createModelDocuments;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* createAcceptedCensusBaseline;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createSourcePause;
  yield* createNativeYardDirectory;
  yield* createVehicleObservation;
  yield* createYardPathRedirect;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES (true, repeat('0', 64), 12, 0, 0, 0)`;
});

function closureSha(source: string, day: string, runId: string, parts: readonly string[]) {
  return createHash("sha256").update(JSON.stringify({ source, day, runId, parts })).digest("hex");
}

const readVehicleState = Effect.fnUntraced(function* (vin: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    xmin: string;
    first_seen_at: number;
    last_seen_at: number;
    kept_last_seen_at: number | null;
    missing_since_at: number | null;
    missing_run_count: number | null;
    yard_last_seen_at: number | null;
    effective_last_seen_at: number;
  }>`SELECT v.xmin::text AS xmin,
      v.first_seen_at::float8 AS first_seen_at,
      v.last_seen_at::float8 AS last_seen_at,
      v.kept_last_seen_at::float8 AS kept_last_seen_at,
      v.missing_since_at::float8 AS missing_since_at,
      v.missing_run_count,
      y.last_seen_at::float8 AS yard_last_seen_at,
      (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at
    FROM inventory.vehicle v
    JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
    WHERE v.vin = ${vin}`;

  if (!row) throw new Error(`Expected vehicle row for ${vin}`);

  return row;
});

test("re-publishing unchanged vehicles writes 0 rows to inventory.vehicle, freezes missing/kept effective last_seen_at against prior yard.last_seen_at, and handles returns, foreign owners, and retained observations", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupSchema;

      const vinSteady = "1FA6P8CF5H5500001";
      const vinDepartReturn = "1FA6P8CF5H5500002";
      const vinDepartStayGone = "1FA6P8CF5H5500003";
      const vinKeptExpire = "1FA6P8CF5H5500004";
      const vinKeptReturn = "1FA6P8CF5H5500005";
      const vinObservedObs = "1FA6P8CF5H5500006";
      const vinForeignOwner = "1FA6P8CF5H5500007";

      const steady = makeVehicle(vinSteady);
      const departReturn = makeVehicle(vinDepartReturn);
      const departStayGone = makeVehicle(vinDepartStayGone);
      const keptExpire = makeVehicle(vinKeptExpire);
      const keptReturn = makeVehicle(vinKeptReturn);
      const observedObs = makeVehicle(vinObservedObs);

      const foreignListingAtRow52 = makeVehicle(vinForeignOwner, {
        source: "row52",
        locationCode: "oakland",
        locationName: "Pick-n-Pull Oakland",
        locationCity: "Oakland",
        state: "California",
        stateAbbr: "CA",
        lat: 37.8,
        lng: -122.27,
      });

      // Seed higher-priority row52 owner on Day 1.
      yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [ROW52_YARD],
            vehicles: [foreignListingAtRow52],
            observedVins: [vinForeignOwner],
          },
          DAY_1,
          { source: "row52", code: "oakland", keepsOwner: () => false },
        ),
      );

      // Day 1: Initial publish of Aero yard.
      const day1Vehicles = [
        steady,
        departReturn,
        departStayGone,
        keptExpire,
        keptReturn,
        observedObs,
      ];

      const res1 = yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [AERO_YARD],
            vehicles: day1Vehicles,
            observedVins: day1Vehicles.map((v) => v.vin),
          },
          DAY_1,
          {
            source: "aero",
            code: "chicago",
            keepsOwner: (src, m) => src === "row52" && m === null,
          },
        ),
      );

      expect(res1.upserted).toBe(6);
      expect(res1.heartbeatUpdated).toBe(0);

      // Attach a retained vehicle_observation row to vinObservedObs so Day 2 MUST update & release it.
      yield* sql`INSERT INTO inventory.vehicle_observation(vin, observed_at)
        VALUES (${vinObservedObs}, ${DAY_1 + 1_000})`;

      const xminDay1 = new Map<string, string>();

      for (const v of [...day1Vehicles, foreignListingAtRow52]) {
        const state = yield* readVehicleState(v.vin);
        expect(state.last_seen_at).toBe(DAY_1);
        expect(state.yard_last_seen_at).toBe(DAY_1);
        expect(state.effective_last_seen_at).toBe(DAY_1);
        xminDay1.set(v.vin, state.xmin);
      }

      // Day 2: Re-publish ALL 6 Aero vehicles unchanged + cross-source observation of row52-owned VIN.
      const res2 = yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [AERO_YARD],
            vehicles: [...day1Vehicles, makeVehicle(vinForeignOwner)],
            observedVins: [...day1Vehicles.map((v) => v.vin), vinForeignOwner],
          },
          DAY_2,
          {
            source: "aero",
            code: "chicago",
            keepsOwner: (src, m) => src === "row52" && m === null,
          },
        ),
      );

      expect(res2.upserted).toBe(0);
      // Only vinObservedObs (retained observation) + vinForeignOwner (protected row52 yard) must update.
      expect(res2.heartbeatUpdated).toBe(2);
      expect(res2.heartbeatSkipped).toBe(5);

      // Unchanged same-yard live cars had ZERO Postgres tuple writes (identical xmin, raw v.last_seen_at = DAY_1),
      // while yard.last_seen_at advanced to DAY_2 and effective_last_seen_at resolves to DAY_2.
      for (const vin of [
        vinSteady,
        vinDepartReturn,
        vinDepartStayGone,
        vinKeptExpire,
        vinKeptReturn,
      ]) {
        const state = yield* readVehicleState(vin);
        expect(xminDay1.get(vin)).toBe(state.xmin);
        expect(state.last_seen_at).toBe(DAY_1);
        expect(state.yard_last_seen_at).toBe(DAY_2);
        expect(state.effective_last_seen_at).toBe(DAY_2);
      }

      // Foreign-owned VIN updated directly without touching row52's yard.last_seen_at.
      const foreignDay2 = yield* readVehicleState(vinForeignOwner);
      expect(foreignDay2.xmin).not.toBe(xminDay1.get(vinForeignOwner));
      expect(foreignDay2.last_seen_at).toBe(DAY_2);
      expect(foreignDay2.yard_last_seen_at).toBe(DAY_1);
      expect(foreignDay2.effective_last_seen_at).toBe(DAY_2);

      // Retained vehicle_observation VIN updated and released its observation row.
      const obsDay2 = yield* readVehicleState(vinObservedObs);
      expect(obsDay2.xmin).not.toBe(xminDay1.get(vinObservedObs));
      expect(obsDay2.last_seen_at).toBe(DAY_2);

      const [obsLeft] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle_observation WHERE vin = ${vinObservedObs}`;

      expect(obsLeft?.n).toBe(0);

      // Day 3:
      // - vinSteady & vinObservedObs stay observed unchanged (0 updates!)
      // - vinDepartReturn & vinDepartStayGone disappear -> marked missing, v.last_seen_at frozen to DAY_2 (prior yard.last_seen_at!)
      // - vinKeptExpire & vinKeptReturn are preserved (kept) -> kept_last_seen_at frozen to DAY_2 (prior yard.last_seen_at!)
      const res3 = yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [AERO_YARD],
            vehicles: [steady, observedObs],
            observedVins: [vinSteady, vinObservedObs],
            preservedVins: new Set([vinKeptExpire, vinKeptReturn]),
          },
          DAY_3,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      expect(res3.upserted).toBe(0);
      expect(res3.heartbeatUpdated).toBe(0);
      expect(res3.heartbeatSkipped).toBe(2);
      expect(res3.keptFrozen).toBe(2);
      expect(res3.markedMissing).toBe(2);

      // Unchanged cars still have identical xmin (0 updates on Day 3 as well).
      const steadyDay3 = yield* readVehicleState(vinSteady);
      expect(xminDay1.get(vinSteady)).toBe(steadyDay3.xmin);
      expect(steadyDay3.last_seen_at).toBe(DAY_1);
      expect(steadyDay3.yard_last_seen_at).toBe(DAY_3);
      expect(steadyDay3.effective_last_seen_at).toBe(DAY_3);

      const obsDay3 = yield* readVehicleState(vinObservedObs);
      expect(obsDay3.xmin).toBe(obsDay2.xmin);
      expect(obsDay3.effective_last_seen_at).toBe(DAY_3);

      // Departed cars MUST freeze v.last_seen_at = DAY_2 (NOT DAY_1 arrival and NOT DAY_3 departure!).
      for (const vin of [vinDepartReturn, vinDepartStayGone]) {
        const state = yield* readVehicleState(vin);
        expect(state.missing_since_at).toBe(DAY_3);
        expect(state.missing_run_count).toBe(1);
        expect(state.kept_last_seen_at).toBeNull();
        expect(state.last_seen_at).toBe(DAY_2);
        expect(state.effective_last_seen_at).toBe(DAY_2);
      }

      // Kept cars MUST freeze kept_last_seen_at = DAY_2 before yard.last_seen_at became DAY_3!
      const keptExpireDay3 = yield* readVehicleState(vinKeptExpire);
      expect(keptExpireDay3.missing_since_at).toBeNull();
      expect(keptExpireDay3.last_seen_at).toBe(DAY_1);
      expect(keptExpireDay3.kept_last_seen_at).toBe(DAY_2);
      expect(keptExpireDay3.effective_last_seen_at).toBe(DAY_2);

      // Day 4:
      // - vinDepartReturn returns! missing_since_at clears to NULL and v.last_seen_at updates to DAY_4.
      // - vinDepartStayGone stays missing (run #2) -> v.last_seen_at MUST remain DAY_2 (not DAY_3!).
      // - vinKeptExpire & vinKeptReturn stay kept -> 0 row updates (already frozen at DAY_2!).
      const res4 = yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [AERO_YARD],
            vehicles: [steady, observedObs, departReturn],
            observedVins: [vinSteady, vinObservedObs, vinDepartReturn],
            preservedVins: new Set([vinKeptExpire, vinKeptReturn]),
          },
          DAY_4,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      expect(res4.upserted).toBe(1);
      expect(res4.heartbeatUpdated).toBe(0);
      expect(res4.heartbeatSkipped).toBe(2);
      expect(res4.keptFrozen).toBe(0);
      expect(res4.markedMissing).toBe(1);

      const returnedDay4 = yield* readVehicleState(vinDepartReturn);
      expect(returnedDay4.missing_since_at).toBeNull();
      expect(returnedDay4.missing_run_count).toBe(0);
      expect(returnedDay4.last_seen_at).toBe(DAY_4);
      expect(returnedDay4.kept_last_seen_at).toBeNull();
      expect(returnedDay4.effective_last_seen_at).toBe(DAY_4);

      const stillMissingDay4 = yield* readVehicleState(vinDepartStayGone);
      expect(stillMissingDay4.missing_since_at).toBe(DAY_3);
      expect(stillMissingDay4.missing_run_count).toBe(2);
      expect(stillMissingDay4.last_seen_at).toBe(DAY_2);
      expect(stillMissingDay4.effective_last_seen_at).toBe(DAY_2);

      // Already-frozen kept car had 0 row updates on Day 4 (same xmin as Day 3).
      const keptExpireDay4 = yield* readVehicleState(vinKeptExpire);
      expect(keptExpireDay4.xmin).toBe(keptExpireDay3.xmin);
      expect(keptExpireDay4.kept_last_seen_at).toBe(DAY_2);
      expect(keptExpireDay4.effective_last_seen_at).toBe(DAY_2);

      // Day 5:
      // - vinKeptReturn is observed again with UNCHANGED listing fields -> MUST NOT skip! Clears kept_last_seen_at = NULL and sets last_seen_at = DAY_5.
      const res5 = yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [AERO_YARD],
            vehicles: [steady, observedObs, departReturn, keptReturn],
            observedVins: [vinSteady, vinObservedObs, vinDepartReturn, vinKeptReturn],
            preservedVins: new Set([vinKeptExpire]),
          },
          DAY_5,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      expect(res5.upserted).toBe(0);
      expect(res5.heartbeatUpdated).toBe(1);
      expect(res5.heartbeatSkipped).toBe(3);

      const keptReturnedDay5 = yield* readVehicleState(vinKeptReturn);
      expect(keptReturnedDay5.kept_last_seen_at).toBeNull();
      expect(keptReturnedDay5.last_seen_at).toBe(DAY_5);
      expect(keptReturnedDay5.effective_last_seen_at).toBe(DAY_5);

      // Day 17 (15 days after DAY_2): vinKeptExpire is past the 14d self-service limit -> expires & marked missing.
      const eligibleDay17 = yield* eligibleKeptVinsByYard(
        "aero",
        [{ code: "chicago", vehicles: [{ vin: vinKeptExpire, reason: "kept" }] }],
        DAY_17,
        new Set(),
      );

      expect(eligibleDay17.size).toBe(0);

      const res17 = yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [AERO_YARD],
            vehicles: [steady, observedObs, departReturn, keptReturn],
            observedVins: [vinSteady, vinObservedObs, vinDepartReturn, vinKeptReturn],
          },
          DAY_17,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      expect(res17.markedMissing).toBe(1);
      // Expired kept car MUST freeze v.last_seen_at to DAY_2 (its kept date), NOT DAY_5 (prior yard.last_seen_at) and NOT DAY_17!
      const expiredKeptDay17 = yield* readVehicleState(vinKeptExpire);
      expect(expiredKeptDay17.missing_since_at).toBe(DAY_17);
      expect(expiredKeptDay17.kept_last_seen_at).toBeNull();
      expect(expiredKeptDay17.last_seen_at).toBe(DAY_2);
      expect(expiredKeptDay17.effective_last_seen_at).toBe(DAY_2);

      // Clock guard rejects a stale publish older than yard.last_seen_at even if all cars are missing/kept.
      const staleAttempt = yield* sql
        .withTransaction(
          reconcileYardInventory(
            {
              yards: [AERO_YARD],
              vehicles: [steady],
              observedVins: [vinSteady],
            },
            DAY_5,
            { source: "aero", code: "chicago", keepsOwner: () => false },
          ),
        )
        .pipe(Effect.result);

      expect(Result.isFailure(staleAttempt)).toBe(true);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("changing any tracked vehicle field triggers an update and advances v.last_seen_at", async () => {
  const mutations: readonly (readonly [string, Partial<CensusVehicle>])[] = [
    ["year", { year: 2020 }],
    ["make", { make: "Honda" }],
    ["model", { model: "Fusion" }],
    ["color", { color: "Blue" }],
    ["stockNumber", { stockNumber: "STK-CHANGED" }],
    ["imageUrl", { imageUrl: "https://example.invalid/updated.jpg" }],
    ["availableDate", { availableDate: "2026-12-02" }],
    ["section", { section: "Import" }],
    ["row", { row: "B9" }],
    ["space", { space: "99" }],
    ["detailsUrl", { detailsUrl: "https://example.invalid/details/changed" }],
    ["partsUrl", { partsUrl: "https://example.invalid/parts/changed" }],
    ["pricesUrl", { pricesUrl: "https://example.invalid/prices/changed" }],
    ["engine", { engine: "2.5L V6" }],
    ["trim", { trim: "Titanium" }],
    ["transmission", { transmission: "Manual" }],
    ["lat", { lat: 41.89 }],
    ["lng", { lng: -87.64 }],
  ];

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupSchema;

      const baseVehicles = mutations.map((_, idx) =>
        makeVehicle(`1FA6P8CF5H56${String(idx).padStart(5, "0")}`),
      );

      yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [AERO_YARD],
            vehicles: baseVehicles,
            observedVins: baseVehicles.map((v) => v.vin),
          },
          DAY_1,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      const xminBefore = new Map<string, string>();

      for (const v of baseVehicles) {
        const state = yield* readVehicleState(v.vin);
        xminBefore.set(v.vin, state.xmin);
      }

      const mutatedVehicles = baseVehicles.map((v, idx) => {
        const entry = mutations[idx];

        if (!entry) throw new Error("Missing mutation entry");

        return { ...v, ...entry[1] };
      });

      const res = yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [AERO_YARD],
            vehicles: mutatedVehicles,
            observedVins: mutatedVehicles.map((v) => v.vin),
          },
          DAY_2,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      expect(res.upserted).toBe(mutations.length);
      expect(res.heartbeatSkipped).toBe(0);

      for (const [idx, [label]] of mutations.entries()) {
        const vin = baseVehicles[idx]?.vin;

        if (!vin) throw new Error(`Missing vin for ${label}`);

        const state = yield* readVehicleState(vin);
        expect(state.xmin).not.toBe(xminBefore.get(vin));
        expect(state.last_seen_at).toBe(DAY_2);
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("multi-page (>2,000 vehicles) reconcileCensusYards keeps prior yard.last_seen_at intact across all batches so page-2 departing and kept vehicles freeze to Day 2", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupSchema;

      const total = 2_010;

      const allVehicles = Array.from({ length: total }, (_, idx) =>
        makeVehicle(`1FA6P8CF5H57${String(idx).padStart(5, "0")}`),
      );

      const page1SteadyVin = allVehicles[5]?.vin;
      const page2DepartVin = allVehicles[2_005]?.vin;
      const page2KeptVin = allVehicles[2_006]?.vin;

      if (!page1SteadyVin || !page2DepartVin || !page2KeptVin)
        throw new Error("Expected page 1 and page 2 test VINs.");

      const stageAndRun = Effect.fnUntraced(function* (
        day: string,
        runId: string,
        claimMs: number,
        vehicles: readonly CensusVehicle[],
        preserved?: ReadonlySet<string>,
      ) {
        const sha = "e".repeat(64);

        const plan: CensusPlan = {
          source: "aero",
          day,
          runId,
          closureSha256: sha,
          startedAt: claimMs - 1_000,
          priorAccepted: total,
          parts: [sha],
          yards: [{ code: "chicago", disposition: "accepted" }],
          expected: {
            raw: vehicles.length,
            processed: vehicles.length,
            rejected: 0,
            unique: vehicles.length,
          },
        };

        yield* sql`INSERT INTO inventory.source_census(source, day, run_id, closure_sha256, plan)
          VALUES ('aero', ${day}::date, ${runId}, ${sha}, ${JSON.stringify(plan)}::jsonb)`;
        yield* sql`INSERT INTO inventory.source_census_yard(source, day, run_id, code, ordinal, data)
          VALUES ('aero', ${day}::date, ${runId}, 'chicago', 0, ${JSON.stringify(AERO_YARD)}::jsonb)`;
        yield* sql`INSERT INTO inventory.source_census_vehicle(source, day, run_id, vin, code, ordinal, position, data)
          SELECT 'aero', ${day}::date, ${runId}, v->>'vin', 'chicago', 0, ord - 1, v
          FROM jsonb_array_elements(${JSON.stringify(vehicles)}::jsonb) WITH ORDINALITY AS t(v, ord)`;
        yield* sql`INSERT INTO inventory.source_census_observation(source, day, run_id, vin, code)
          SELECT 'aero', ${day}::date, ${runId}, v->>'vin', 'chicago'
          FROM jsonb_array_elements(${JSON.stringify(vehicles)}::jsonb) AS t(v)`;

        yield* sql.withTransaction(
          reconcileCensusYards(
            plan,
            claimMs,
            preserved ? new Map([["chicago", preserved]]) : undefined,
          ),
        );
      });

      // Day 1: Seed 2,010 vehicles across 2 batches.
      yield* stageAndRun("2026-12-01", "mp-d1", DAY_1, allVehicles);

      const page1XminDay1 = (yield* readVehicleState(page1SteadyVin)).xmin;
      const page2DepartXminDay1 = (yield* readVehicleState(page2DepartVin)).xmin;

      // Day 2: Republish all 2,010 unchanged -> 0 vehicle updates across BOTH pages, yard.last_seen_at = DAY_2.
      yield* stageAndRun("2026-12-02", "mp-d2", DAY_2, allVehicles);

      const page1Day2 = yield* readVehicleState(page1SteadyVin);
      expect(page1Day2.xmin).toBe(page1XminDay1);
      expect(page1Day2.last_seen_at).toBe(DAY_1);
      expect(page1Day2.yard_last_seen_at).toBe(DAY_2);
      expect(page1Day2.effective_last_seen_at).toBe(DAY_2);

      const page2DepartDay2 = yield* readVehicleState(page2DepartVin);
      expect(page2DepartDay2.xmin).toBe(page2DepartXminDay1);
      expect(page2DepartDay2.last_seen_at).toBe(DAY_1);
      expect(page2DepartDay2.effective_last_seen_at).toBe(DAY_2);

      // Day 3: Drop page2DepartVin and keep page2KeptVin (both live on Page 2, after the 2,000-row boundary!).
      const day3Vehicles = allVehicles.filter(
        (v) => v.vin !== page2DepartVin && v.vin !== page2KeptVin,
      );

      yield* stageAndRun("2026-12-03", "mp-d3", DAY_3, day3Vehicles, new Set([page2KeptVin]));

      const page2DepartDay3 = yield* readVehicleState(page2DepartVin);
      expect(page2DepartDay3.missing_since_at).toBe(DAY_3);
      expect(page2DepartDay3.last_seen_at).toBe(DAY_2);
      expect(page2DepartDay3.effective_last_seen_at).toBe(DAY_2);
      expect(page2DepartDay3.yard_last_seen_at).toBe(DAY_3);

      const page2KeptDay3 = yield* readVehicleState(page2KeptVin);
      expect(page2KeptDay3.missing_since_at).toBeNull();
      expect(page2KeptDay3.last_seen_at).toBe(DAY_1);
      expect(page2KeptDay3.kept_last_seen_at).toBe(DAY_2);
      expect(page2KeptDay3.effective_last_seen_at).toBe(DAY_2);
      expect(page2KeptDay3.yard_last_seen_at).toBe(DAY_3);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("end-to-end publishSourceCensus with skipped heartbeats produces accurate freshness across yard snapshots, search, alerts, model pages, public yard feed, and MCP", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupSchema;

      // Anchor dates near current time so publishSourceCensus clock checks succeed.
      const day5Ms = Math.trunc(Date.now()) - 60_000;
      const day1Ms = day5Ms - 4 * DAY_MS;
      const day2Ms = day1Ms + DAY_MS;
      const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

      const allVehicles = Array.from({ length: 100 }, (_, i) =>
        makeVehicle(`1FA6P8CF5H58${String(i).padStart(5, "0")}`, {
          availableDate: isoDay(day1Ms),
          ...(i === 0 || i === 99 ? { color: "Emerald" } : undefined),
        }),
      );

      const freshVin = allVehicles[0]?.vin;
      const keptVin = allVehicles[99]?.vin;

      if (!freshVin || !keptVin) throw new Error("Expected fresh and kept test VINs.");

      const sha = "f".repeat(64);

      const taxonomy = [
        { name: "Ford", slug: "ford", key: "FORD", models: [{ name: "Focus", slug: "focus" }] },
      ];

      yield* sql`INSERT INTO inventory.search_visibility(singleton, captured_at, owner_hidden, publications)
        VALUES (true, ${day1Ms - DAY_MS}, '[]'::jsonb, ${JSON.stringify([{ source: "aero", publishedAt: day1Ms - DAY_MS }])}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard_page_publication(singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${day1Ms - DAY_MS}, 1, ${JSON.stringify(taxonomy)}::jsonb)`;

      const [initialContext] = YardContext.contexts(
        [
          {
            source: "aero",
            code: "chicago",
            name: "Aero Chicago",
            city: "Chicago",
            state: "IL",
            lat: 41.88,
            lng: -87.63,
            count: 100,
            inventoryUrl: null,
            publishedAt: day1Ms - DAY_MS,
            departedAt: null,
            metadata: null,
            check: { at: day1Ms - DAY_MS, lastArrivalAt: day1Ms - DAY_MS },
          },
        ],
        {
          capturedAt: day1Ms - DAY_MS,
          publications: [{ source: "aero", publishedAt: day1Ms - DAY_MS }],
          ownerHidden: [],
        },
      );

      if (!initialContext) throw new Error("Expected initial yard context.");

      yield* sql`INSERT INTO inventory.native_yard_directory(singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, ${JSON.stringify([
          {
            source: "aero",
            code: "chicago",
            name: "Aero Chicago",
            city: "Chicago",
            state: "IL",
            lat: 41.88,
            lng: -87.63,
            count: 100,
            inventoryUrl: null,
            publishedAt: day1Ms - DAY_MS,
            departedAt: null,
            metadata: null,
            check: { at: day1Ms - DAY_MS, lastArrivalAt: day1Ms - DAY_MS },
          },
        ])}::jsonb, ${day1Ms - DAY_MS}, ${JSON.stringify(taxonomy)}::jsonb, '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context(path, source, code, context)
        VALUES (${initialContext.yard.path.href}, 'aero', 'chicago', ${JSON.stringify(initialContext)}::jsonb)`;

      yield* sql`INSERT INTO inventory.car_sitemap(singleton, paths, last_published_at, captured_at,
          projection_sequence, capture_sha256, make_catalog)
        VALUES (true, ARRAY['/cars/ford'], ${day1Ms - DAY_MS}, ${day1Ms - DAY_MS}, 1, ${sha}, '{"pages":[],"routes":{},"history":[]}')`;

      yield* sql`INSERT INTO inventory.model_publication VALUES (true, ${day1Ms - DAY_MS}, 1, '{"makes":[],"retired":{}}'::jsonb)`;

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "seed-e2e",
        publishedAt: day1Ms - DAY_MS,
        accepted: 100,
        sha256: sha,
        yards: [{ code: "chicago", accepted: 100 }],
      });

      const publishDay = Effect.fnUntraced(function* (
        runId: string,
        atMs: number,
        priorAccepted: number,
        vehicles: readonly CensusVehicle[],
        keptVins: readonly string[] = [],
      ) {
        const day = isoDay(atMs);

        const part: CensusPart = {
          ordinal: 0,
          yards: [AERO_YARD],
          vehicles,
          observed: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
          raw: vehicles.length,
          processed: vehicles.length,
          rejected: 0,
        };

        const digest = censusPartDigest(part);

        const id: CensusIdentity = {
          source: "aero",
          day,
          runId,
          closureSha256: closureSha("aero", day, runId, [digest]),
        };

        const [firstKept, ...restKept] = keptVins;

        yield* openSourceCensus({
          ...id,
          startedAt: atMs - 5_000,
          ordinaryClock: { commitStartedAt: atMs, publishedAt: atMs + 1_000 },
          priorAccepted,
          parts: [digest],
          yards: [{ code: "chicago", disposition: "accepted" }],
          ...(firstKept !== undefined
            ? {
                keptYards: [
                  {
                    code: "chicago",
                    vehicles: [
                      { vin: firstKept, reason: "kept-test" },
                      ...restKept.map((vin) => ({ vin, reason: "kept-test" })),
                    ],
                  },
                ],
              }
            : undefined),
          expected: {
            raw: vehicles.length,
            processed: vehicles.length,
            rejected: 0,
            unique: vehicles.length,
          },
        });
        yield* stageSourceCensusPart(id, part);

        return yield* publishSourceCensus(id);
      });

      // Day 1: Publish all 100 cars.
      yield* publishDay("e2e-d1", day1Ms, 100, allVehicles);
      const freshXminDay1 = (yield* readVehicleState(freshVin)).xmin;

      // Day 2: Republish all 100 unchanged -> 0 vehicle updates, yard.last_seen_at = day2Ms.
      yield* publishDay("e2e-d2", day2Ms, 100, allVehicles);

      // Day 5 (4 days after Day 1, 3 days after Day 2): 99 unchanged live + 1 kept car (keptVin).
      yield* publishDay("e2e-d5", day5Ms, 100, allVehicles.slice(0, 99), [keptVin]);

      // Confirm freshVin NEVER had a vehicle row update since Day 1, while keptVin froze at Day 2!
      const freshState = yield* readVehicleState(freshVin);
      expect(freshState.xmin).toBe(freshXminDay1);
      expect(freshState.last_seen_at).toBe(day1Ms);
      expect(freshState.yard_last_seen_at).toBe(day5Ms);
      expect(freshState.effective_last_seen_at).toBe(day5Ms);

      const keptState = yield* readVehicleState(keptVin);
      expect(keptState.last_seen_at).toBe(day1Ms);
      expect(keptState.kept_last_seen_at).toBe(day2Ms);
      expect(keptState.effective_last_seen_at).toBe(day2Ms);

      // 1. Yard snapshots sync + yard page HTML freshness:
      // freshVin (v.last_seen_at = day1Ms, y.last_seen_at = day5Ms) shows NO stale label;
      // keptVin (kept_last_seen_at = day2Ms, 3d old at day5Ms) shows "Last checked <Day 2>".
      const { store } = memorySnapshotStore();
      const synced = yield* syncYardSnapshots(store);
      expect(synced.status).toBe("published");

      const fmtLabel = (ms: number) =>
        `Last checked ${new Intl.DateTimeFormat("en-US", {
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }).format(new Date(ms))}`;

      const [ctxRow] = yield* sql<{ path: string; slug: string }>`
        SELECT path, context->'yard'->'path'->>'slug' AS slug
        FROM inventory.current_yard_context WHERE source = 'aero' AND code = 'chicago'`;

      if (!ctxRow) throw new Error("Expected current_yard_context row.");
      const route = YardDetailRoute.parse(ctxRow.path);

      if (!route) throw new Error("Expected valid yard route.");

      const pageRes = yield* readYardPage(
        store,
        ctxRow.path,
        route,
        "canonical",
        createYardPageMemory(),
      );

      const pageJson = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ html: Schema.String })),
      )(yield* Effect.tryPromise(() => HttpServerResponse.toWeb(pageRes).text()));

      expect(pageJson.html).toContain(fmtLabel(day2Ms));
      expect(pageJson.html).not.toContain(fmtLabel(day1Ms));
      expect(pageJson.html.match(/Last checked/gu)).toHaveLength(1);

      // 2. Search freshness labels (searchDashboard):
      const freshSearch = yield* searchDashboard(
        new URLSearchParams(`q=${freshVin}`),
        day5Ms,
        { tier: "full", hiddenSources: [] },
        new Map([["aero:chicago", day5Ms]]),
      );

      expect(freshSearch.hits[0]?.["objectID"]).toBe(freshVin);
      expect(freshSearch.hits[0]?.["yardConfirmedAt"]).toBeUndefined();

      const keptSearch = yield* searchDashboard(
        new URLSearchParams(`q=${keptVin}`),
        day5Ms,
        { tier: "full", hiddenSources: [] },
        new Map([["aero:chicago", day5Ms]]),
      );

      expect(keptSearch.hits[0]?.["objectID"]).toBe(keptVin);
      expect(keptSearch.hits[0]?.["yardConfirmedAt"]).toBe(Math.trunc(day2Ms));

      // 3. Alerts freshness labels (matchAlertInSnapshot):
      const freshAlert = yield* matchAlertInSnapshot(
        {
          query: freshVin,
          filters: {},
          hiddenSources: [],
          lastCheckedAtMs: null,
          checkedThroughMs: day5Ms,
        },
        new Map([["aero:chicago", day5Ms]]),
      );

      expect(freshAlert.vehicles[0]?.id).toBe(freshVin);
      expect(freshAlert.vehicles[0]?.yardConfirmedAt).toBeUndefined();

      const keptAlert = yield* matchAlertInSnapshot(
        {
          query: keptVin,
          filters: {},
          hiddenSources: [],
          lastCheckedAtMs: null,
          checkedThroughMs: day5Ms,
        },
        new Map([["aero:chicago", day5Ms]]),
      );

      expect(keptAlert.vehicles[0]?.id).toBe(keptVin);
      expect(keptAlert.vehicles[0]?.yardConfirmedAt).toBe(Math.trunc(day2Ms));

      // 4. Site snapshots model page (refreshSite + createSitePages):
      const siteRefreshed = yield* refreshSite(store, { refresh: "release", release: 1 });
      expect(siteRefreshed).toMatchObject({ status: "published", fellBack: [], leftOut: [] });

      const modelAnswer = yield* createSitePages().answer(store, "/cars/ford/focus");
      expect(modelAnswer?.kind).toBe("page");

      if (modelAnswer?.kind === "page" && modelAnswer.page.kind === "model") {
        const modelArrivalByVin = new Map(
          modelAnswer.page.page.arrivals.map((item) => [item.vin, item.last_seen_at]),
        );

        expect(modelArrivalByVin.get(freshVin)).toBe(day5Ms);
      } else {
        throw new Error("Expected /cars/ford/focus model snapshot page.");
      }

      // 5. Public yard feed (readPublicYardFeed year_desc tie-breaker):
      const feedRes = yield* readPublicYardFeed(
        ctxRow.slug,
        new URLSearchParams("sort=year_desc&q=Emerald"),
      );

      const feedJson = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            vehicles: Schema.Array(Schema.Struct({ vin: Schema.NullOr(Schema.String) })),
          }),
        ),
      )(yield* Effect.tryPromise(() => HttpServerResponse.toWeb(feedRes).text()));

      expect(feedJson.vehicles.map((v) => v.vin)).toEqual([freshVin, keptVin]);

      // 6. MCP tool (get_yard_inventory) reads live inventory accurately after skipped heartbeats:
      const mcpWebRequest = new Request("https://junkyardindex.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_yard_inventory",
            arguments: { yard: "Aero Chicago", limit: 5 },
          },
        }),
      });

      const mcpRes = yield* handleMcpHttpRequest({
        rateLimiter: createMcpRateLimiter(),
      }).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(mcpWebRequest),
        ),
      );

      const mcpWeb = HttpServerResponse.toWeb(mcpRes);
      expect(mcpWeb.status).toBe(200);
      const mcpText = yield* Effect.tryPromise(() => mcpWeb.text());
      expect(mcpText).toContain("Aero Chicago");
      expect(mcpText).toContain("Focus");
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
