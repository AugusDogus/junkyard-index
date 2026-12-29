import { PgliteClient } from "@effect/sql-pglite";
import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { DAY_MS } from "@junkyard-index/inventory/yard-freshness";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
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
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import type {
  CensusKeptYard,
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "./contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "./source.ts";

const makeYard = (source: CensusYard["source"], code: string): CensusYard => ({
  source,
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

const makeVehicle = (
  source: CensusVehicle["source"],
  locationCode: string,
  index: number,
  availableDate: string,
): CensusVehicle => ({
  source,
  vin: `1KEPT${String(index).padStart(12, "0")}`,
  year: 2018,
  make: "Chevrolet",
  model: "Equinox",
  color: "Silver",
  stockNumber: `STK-${index}`,
  imageUrl: null,
  availableDate,
  locationCode,
  locationName: `Yard ${locationCode}`,
  locationCity: "Kansas City",
  state: "Missouri",
  stateAbbr: "MO",
  lat: 39.0997,
  lng: -94.5786,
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
  yield* addVehicleSpecFilters;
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
  yield* addPublicationClock;
  yield* allowSameDayOperatorRepublish;
  yield* addYardLastSeenAt;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES(true, repeat('0', 64), 1, 0, 0, 0)`;
});

const publishRun = (params: {
  readonly source: CensusPlan["source"];
  readonly day: CensusPlan["day"];
  readonly runId: string;
  readonly startedAt: number;
  readonly priorAccepted: number;
  readonly yard: CensusYard;
  readonly vehicles: readonly CensusVehicle[];
  readonly keptYards?: readonly CensusKeptYard[];
}) =>
  Effect.gen(function* () {
    const part: CensusPart = {
      ordinal: 0,
      yards: [params.yard],
      vehicles: [...params.vehicles],
      observed: params.vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
      raw: params.vehicles.length,
      processed: params.vehicles.length,
      rejected: 0,
    };

    const digest = censusPartDigest(part);

    const identity = {
      source: params.source,
      day: params.day,
      runId: params.runId,
      closureSha256: digest,
    };

    const plan: CensusPlan = {
      ...identity,
      startedAt: params.startedAt,
      ordinaryClock: {
        commitStartedAt: params.startedAt,
        publishedAt: params.startedAt,
      },
      priorAccepted: params.priorAccepted,
      parts: [digest],
      yards: [{ code: params.yard.code, disposition: "accepted" }],
      expected: {
        raw: params.vehicles.length,
        processed: params.vehicles.length,
        rejected: 0,
        unique: params.vehicles.length,
      },
      ...(params.keptYards?.length ? { keptYards: [...params.keptYards] } : undefined),
    };

    yield* openSourceCensus(plan);
    yield* stageSourceCensusPart(identity, part);

    return yield* publishSourceCensus(identity);
  });

test("kept vehicles stay live across consecutive crawls without observation or last_seen_at refresh, recover cleanly, and expire at 14d (self-service) and 30d (full-service)", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day1Ms = Date.parse("2026-12-01T10:00:00Z");
      const yard = makeYard("aero", "chicago");

      const allVehicles = Array.from({ length: 100 }, (_, i) =>
        makeVehicle("aero", "chicago", i + 1, "2026-12-01T08:00:00.000Z"),
      );

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "aero-seed",
        publishedAt: day1Ms - DAY_MS,
        accepted: 100,
        sha256: "a".repeat(64),
        yards: [{ code: "chicago", accepted: 100 }],
      });

      const r1 = yield* publishRun({
        source: "aero",
        day: "2026-12-01",
        runId: "aero-d1",
        startedAt: day1Ms,
        priorAccepted: 100,
        yard,
        vehicles: allVehicles,
      });

      expect(r1.accepted).toBe(100);
      expect(r1.observed).toBe(100);

      // Day 2 & Day 3 (72h window): 25 cars kept via general keptYards contract.
      const keptVins = allVehicles.slice(75).map((v) => v.vin);
      const [firstKeptVin, ...restKeptVins] = keptVins;

      if (!firstKeptVin) throw new Error("Expected kept VINs");

      const keptYards: CensusKeptYard[] = [
        {
          code: "chicago",
          vehicles: [
            { vin: firstKeptVin, reason: "source-model-unreadable" },
            ...restKeptVins.map((vin) => ({ vin, reason: "source-model-unreadable" })),
          ],
        },
      ];

      for (const [offsetDays, day, runId, prior] of [
        [1, "2026-12-02", "aero-d2", 100],
        [3, "2026-12-04", "aero-d3", 75],
      ] as const) {
        const at = day1Ms + offsetDays * DAY_MS;

        const r = yield* publishRun({
          source: "aero",
          day,
          runId,
          startedAt: at,
          priorAccepted: prior,
          yard,
          vehicles: allVehicles.slice(0, 75),
          keptYards,
        });

        expect(r.accepted).toBe(75);
        expect(r.observed).toBe(75);

        const keptRows = yield* sql<{
          vin: string;
          last_seen_at: number;
          missing_since_at: number | null;
        }>`SELECT vin, last_seen_at::float8 AS last_seen_at, missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle WHERE vin IN (SELECT jsonb_array_elements_text(${JSON.stringify(keptVins)}::jsonb))`;

        expect(keptRows).toHaveLength(25);
        expect(keptRows.every((row) => row.missing_since_at === null)).toBe(true);
        expect(keptRows.every((row) => row.last_seen_at === day1Ms)).toBe(true);

        const [obsCount] = yield* sql<{ n: number }>`
          SELECT count(*)::integer AS n FROM inventory.vehicle_observation
          WHERE observed_at = ${at}
            AND vin IN (SELECT jsonb_array_elements_text(${JSON.stringify(keptVins)}::jsonb))`;

        expect(obsCount?.n).toBe(0);
      }

      // Day 15 (14d exact since day1Ms): self-service yard age limit (14d) expires kept cars -> marked missing normally & deleted from search.vehicle.
      const day15Ms = day1Ms + 14 * DAY_MS;

      const rExp = yield* publishRun({
        source: "aero",
        day: "2026-12-15",
        runId: "aero-d15",
        startedAt: day15Ms,
        priorAccepted: 75,
        yard,
        vehicles: allVehicles.slice(0, 75),
        keptYards,
      });

      expect(rExp.accepted).toBe(75);

      const [missingCount] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle
        WHERE missing_since_at = ${day15Ms}
          AND vin IN (SELECT jsonb_array_elements_text(${JSON.stringify(keptVins)}::jsonb))`;

      const [searchMissingCount] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM search.vehicle
        WHERE (card->>'isMissing')::boolean IS TRUE
          AND vin IN (SELECT jsonb_array_elements_text(${JSON.stringify(keptVins)}::jsonb))`;

      expect(missingCount?.n).toBe(25);
      expect(searchMissingCount?.n).toBe(25);

      // Day 18 (3d after missing_since_at): normal departure cleanup deletes expired cars from inventory + search.
      const day18Ms = day1Ms + 17 * DAY_MS;

      yield* publishRun({
        source: "aero",
        day: "2026-12-18",
        runId: "aero-d18",
        startedAt: day18Ms,
        priorAccepted: 75,
        yard,
        vehicles: allVehicles.slice(0, 75),
        keptYards,
      });

      const [searchAfterDelete] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM search.vehicle
        WHERE vin IN (SELECT jsonb_array_elements_text(${JSON.stringify(keptVins)}::jsonb))`;

      expect(searchAfterDelete?.n).toBe(0);

      // Recovery on Day 19: 23 of the 25 cars reappear -> last_seen_at refreshes and they return to search.vehicle; 2 stay gone.
      const day19Ms = day1Ms + 18 * DAY_MS;

      yield* publishRun({
        source: "aero",
        day: "2026-12-19",
        runId: "aero-d19",
        startedAt: day19Ms,
        priorAccepted: 75,
        yard,
        vehicles: allVehicles.slice(0, 98),
      });

      const [liveAfterRecovery] = yield* sql<{ n: number; rawRefreshed: number }>`
        SELECT count(*) FILTER (WHERE (${effectiveLastSeenAtSql(sql, "v", "y")}) = ${day19Ms})::integer AS n,
          count(*) FILTER (WHERE v.last_seen_at = ${day19Ms})::integer AS "rawRefreshed"
        FROM inventory.vehicle v
        JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
        WHERE v.source = 'aero' AND v.location_code = 'chicago' AND v.missing_since_at IS NULL`;

      const [searchAfterRecovery] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM search.vehicle
        WHERE source = 'aero' AND location_code = 'chicago'`;

      expect(liveAfterRecovery?.n).toBe(98);
      expect(liveAfterRecovery?.rawRefreshed).toBe(23);
      expect(searchAfterRecovery?.n).toBe(98);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("full-service yard keeps vehicles through 29d, expires at 30d, and enforces the 30% kept cap", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day1Ms = Date.parse("2026-11-01T10:00:00Z");
      const yard = makeYard("alsauto", "franklin");

      const allVehicles = Array.from({ length: 400 }, (_, i) =>
        makeVehicle("alsauto", "franklin", i + 1, "2026-11-01T08:00:00.000Z"),
      );

      yield* seedSourceCensusBaseline({
        source: "alsauto",
        runId: "alsauto-seed",
        publishedAt: day1Ms - DAY_MS,
        accepted: 400,
        sha256: "b".repeat(64),
        yards: [{ code: "franklin", accepted: 400 }],
      });

      yield* publishRun({
        source: "alsauto",
        day: "2026-11-01",
        runId: "alsauto-d1",
        startedAt: day1Ms,
        priorAccepted: 400,
        yard,
        vehicles: allVehicles,
      });

      const toKept = (slice: readonly CensusVehicle[]): CensusKeptYard[] => {
        const [first, ...rest] = slice.map((v) => ({ vin: v.vin, reason: "partial-read" }));

        return first ? [{ code: "franklin", vehicles: [first, ...rest] }] : [];
      };

      // 31% kept (276 staged + 124 kept = 400 -> 31%) fails closed in publishSourceCensus.
      const overCap = yield* publishRun({
        source: "alsauto",
        day: "2026-11-02",
        runId: "alsauto-over",
        startedAt: day1Ms + DAY_MS,
        priorAccepted: 400,
        yard,
        vehicles: allVehicles.slice(0, 276),
        keptYards: toKept(allVehicles.slice(276)),
      }).pipe(Effect.flip);

      expect(overCap._tag).toBe("SourceCensusConflict");
      expect(overCap.message).toContain("30% kept vehicle limit");

      // Exact 30% kept (280 staged + 120 kept = 400) succeeds at Day 29 (< 30d full-service limit).
      const day29 = yield* publishRun({
        source: "alsauto",
        day: "2026-11-30",
        runId: "alsauto-d29",
        startedAt: day1Ms + 29 * DAY_MS,
        priorAccepted: 400,
        yard,
        vehicles: allVehicles.slice(0, 280),
        keptYards: toKept(allVehicles.slice(280)),
      });

      expect(day29.accepted).toBe(280);

      const [liveAt29] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle
        WHERE source = 'alsauto' AND location_code = 'franklin' AND missing_since_at IS NULL`;

      expect(liveAt29?.n).toBe(400);

      // Day 30 (>= 30d full-service limit): kept vehicles expire and are marked missing.
      yield* publishRun({
        source: "alsauto",
        day: "2026-12-01",
        runId: "alsauto-d30",
        startedAt: day1Ms + 30 * DAY_MS,
        priorAccepted: 280,
        yard,
        vehicles: allVehicles
          .slice(0, 280)
          .map((v, i) => (i === 0 ? { ...v, availableDate: "2026-12-01T08:00:00.000Z" } : v)),
        keptYards: toKept(allVehicles.slice(280)),
      });

      const [liveAt30] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle
        WHERE source = 'alsauto' AND location_code = 'franklin' AND missing_since_at IS NULL`;

      expect(liveAt30?.n).toBe(280);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
