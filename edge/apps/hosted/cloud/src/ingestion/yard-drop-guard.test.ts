import { PgliteClient } from "@effect/sql-pglite";
import type { IngestionSource } from "@junkyard-index/inventory/source";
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
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { seedSourceCensusBaseline } from "../publication/baseline.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import {
  runSourceDailyIngestion,
  YARD_DROP_GUARD_CONFIRM_WINDOW_DAYS,
  YARD_DROP_GUARD_MAX_DROP_RATIO,
  YARD_DROP_GUARD_MIN_PRIOR,
  type ProgressCheckpointStore,
  type YardDropGuardStore,
  type YardDropPreservedAlert,
} from "./census-driver.ts";
import type { ChunkRunner } from "./container-client.ts";
import {
  clearProgressCheckpoint,
  deleteBucketKeys,
  readProgressCheckpoint,
  readStreamedVehiclePart,
  readYardDropGuardState,
  storeProgressCheckpoint,
  storeStreamedVehiclePart,
  storeYardDropGuardState,
  type HandoffBucket,
} from "./handoff-store.ts";
import type { RunDiagnostics } from "./run-diagnostics.ts";

const makeYard = (source: CensusYard["source"], code: string): CensusYard => ({
  source,
  code,
  name: `Yard ${code}`,
  operator: `Yard ${code}`,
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
  vinPrefix: string,
  index: number,
  availableDate: string,
): CensusVehicle => ({
  source,
  vin: `${vinPrefix}${String(index).padStart(17 - vinPrefix.length, "0")}`,
  year: 2018,
  make: "Honda",
  model: "Civic",
  color: "Silver",
  stockNumber: `STK-${locationCode}-${index}`,
  imageUrl: null,
  availableDate,
  locationCode,
  locationName: `Yard ${locationCode}`,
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
  yield* addVehicleSpecFilters;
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
  yield* createAuth;
  yield* createAlertPreferences;
  yield* createAlertHandoff;
  yield* createAlertInbox;
  yield* createSourceCensus;
  yield* allowSameDayOperatorRepublish;
  yield* createNativeYardDirectory;
  yield* createSourcePause;
  yield* createVehicleObservation;
  yield* createIngestionSourceDay;
  yield* addIngestionSourceDayFailedAttempts;
  yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
    VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES(true, repeat('0', 64), 1, 0, 0, 0)`;
});

function createMockR2() {
  const objects = new Map<string, string>();

  const bucket: HandoffBucket = {
    put: (key, value) =>
      Effect.sync(() => {
        objects.set(key, value instanceof Uint8Array ? new TextDecoder().decode(value) : value);

        return null;
      }),
    get: (key) =>
      Effect.sync(() => {
        const text = objects.get(key);

        return text === undefined ? null : { text: () => Effect.succeed(text) };
      }),
    delete: (keys) =>
      Effect.sync(() => {
        for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
      }),
    list: (options) =>
      Effect.sync(() => {
        const prefix = options?.prefix ?? "";
        const matched: { readonly key: string }[] = [];

        for (const key of objects.keys()) {
          if (key.startsWith(prefix)) matched.push({ key });
        }

        return {
          objects: matched,
          truncated: false,
        };
      }),
  };

  const progressStore: ProgressCheckpointStore = {
    load: (day, source) => readProgressCheckpoint(bucket, day, source),
    save: (checkpoint) =>
      storeProgressCheckpoint(bucket, checkpoint).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    clear: (day, source, options) =>
      clearProgressCheckpoint(bucket, day, source, options).pipe(Effect.ignore),
    writePart: (key, vehicles) => storeStreamedVehiclePart(bucket, key, vehicles),
    readPart: (key) => readStreamedVehiclePart(bucket, key),
    deleteParts: (keys) => deleteBucketKeys(bucket, keys).pipe(Effect.ignore),
  };

  const yardDropGuardStore: YardDropGuardStore = {
    load: (source) => readYardDropGuardState(bucket, source),
    save: (source, yards, nowMs) =>
      storeYardDropGuardState(bucket, source, yards, nowMs).pipe(Effect.ignore),
  };

  return { bucket, progressStore, yardDropGuardStore, objects };
}

const backdateCommittedAt = (source: IngestionSource, day: string, committedAtMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE inventory.source_census
      SET receipt = jsonb_set(receipt, '{committedAt}', to_jsonb(${committedAtMs}::bigint))
      WHERE source = ${source} AND day = ${day}::date AND receipt IS NOT NULL`;
  });

const liveCountForYard = (source: IngestionSource, code: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [row] = yield* sql<{ n: number }>`SELECT count(*)::integer AS n
      FROM inventory.vehicle
      WHERE source = ${source} AND location_code = ${code} AND missing_since_at IS NULL`;

    return row?.n ?? 0;
  });

test("census-driver defense-in-depth preserves yards listed in cursor.preserved (string[] or object[]) even if connector leaked them into onYards", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const clock = yield* TestClock.make();
      const day1 = "2026-12-24";
      const day2 = "2026-12-25";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const day2Ms = Date.parse(`${day2}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "autorecycler",
        runId: "ar-seed-0",
        publishedAt: day1Ms - 86_400_000,
        accepted: 200,
        sha256: "a".repeat(64),
        yards: [
          { code: "yard-a", accepted: 120 },
          { code: "yard-b", accepted: 80 },
        ],
      });

      const yardAVehicles = Array.from({ length: 120 }, (_, i) =>
        makeVehicle("autorecycler", "yard-a", "1ARAA", i + 1, arrivalIso),
      );

      const yardBVehicles = Array.from({ length: 80 }, (_, i) =>
        makeVehicle("autorecycler", "yard-b", "1ARBB", i + 1, arrivalIso),
      );

      // Day 1: clean publish of both yards.
      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const day1Runner: ChunkRunner = {
        runChunk: () =>
          Effect.succeed({
            source: "autorecycler",
            status: "complete",
            terminal: true,
            cursor: { phase: "complete" },
            pagesProcessed: 1,
            raw: 200,
            processed: 200,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: [...yardAVehicles, ...yardBVehicles],
            yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-b")],
            observedVins: [],
            errors: [],
          }),
      };

      const d1 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day1,
        runId: "ar-d1",
        runner: day1Runner,
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(80);
      yield* backdateCommittedAt("autorecycler", day1, day1Ms + 1_000);

      // Day 2: buggy connector leaks yard-b into `yards` (onYards) with 0 vehicles while
      // listing "yard-b" in `cursor.preserved` (like Hollander durable cursor string[]).
      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));
      const diagnostics: RunDiagnostics[] = [];

      const buggyDay2Runner: ChunkRunner = {
        runChunk: () =>
          Effect.succeed({
            source: "autorecycler",
            status: "complete",
            terminal: true,
            cursor: { phase: "complete", preserved: ["yard-b"] },
            pagesProcessed: 1,
            raw: 120,
            processed: 120,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: yardAVehicles,
            yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-b")],
            observedVins: [],
            errors: [],
          }),
      };

      const d2 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day2,
        runId: "ar-d2",
        runner: buggyDay2Runner,
        onDiagnostics: (record) =>
          Effect.sync(() => {
            diagnostics.push(record);
          }),
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2).toMatchObject({
        status: "published",
        accepted: 120,
        yards: 1,
      });
      // yard-b's 80 live cars MUST remain completely untouched!
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(80);
      expect(diagnostics[0]?.preservedYards).toContain("yard-b");
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("per-yard drop guard preserves >60% non-zero drop on streamed R2 source without rejecting sibling yards", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const clock = yield* TestClock.make();
      const r2 = createMockR2();
      const day1 = "2026-12-24";
      const day2 = "2026-12-25";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const day2Ms = Date.parse(`${day2}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "autorecycler",
        runId: "ar-r2-seed",
        publishedAt: day1Ms - 86_400_000,
        accepted: 1200,
        sha256: "b".repeat(64),
        yards: [
          { code: "yard-a", accepted: 1100 },
          { code: "yard-b", accepted: 100 },
        ],
      });

      const yardAVehicles = Array.from({ length: 1100 }, (_, i) =>
        makeVehicle("autorecycler", "yard-a", "2ARAA", i + 1, arrivalIso),
      );

      const yardBVehicles = Array.from({ length: 100 }, (_, i) =>
        makeVehicle("autorecycler", "yard-b", "2ARBB", i + 1, arrivalIso),
      );

      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day1,
        runId: "r2-d1",
        progressStore: r2.progressStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 1200,
              processed: 1200,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yardAVehicles, ...yardBVehicles],
              yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-b")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(100);
      yield* backdateCommittedAt("autorecycler", day1, day1Ms + 1_000);

      // Day 2: yard-b drops from 100 -> 39 (61% drop > 60%) across streamed R2 parts!
      // yard-b MUST be preserved, its 39 vehicles stripped from streamed R2 parts,
      // yard-a publishes cleanly, and all 100 live cars in yard-b stay untouched.
      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d2 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day2,
        runId: "r2-d2",
        progressStore: r2.progressStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 1139,
              processed: 1139,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yardAVehicles, ...yardBVehicles.slice(0, 39)],
              yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-b")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2).toMatchObject({
        status: "published",
        accepted: 1100,
        yards: 1,
      });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(100);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("per-yard drop guard enforces 2-day confirmation across separate UTC days, ignores prior < 50, emits ops alert once, and rejects same-day or failed confirmations", async () => {
  expect(YARD_DROP_GUARD_MIN_PRIOR).toBe(50);
  expect(YARD_DROP_GUARD_MAX_DROP_RATIO).toBe(0.6);
  expect(YARD_DROP_GUARD_CONFIRM_WINDOW_DAYS).toBe(7);

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const clock = yield* TestClock.make();
      const r2 = createMockR2();
      const day1 = "2026-12-23";
      const day2 = "2026-12-24";
      const day3 = "2026-12-25";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const day2Ms = Date.parse(`${day2}T10:00:00Z`);
      const day3Ms = Date.parse(`${day3}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "autorecycler",
        runId: "ar-2day-seed",
        publishedAt: day1Ms - 86_400_000,
        accepted: 279,
        sha256: "c".repeat(64),
        yards: [
          { code: "yard-a", accepted: 150 },
          { code: "yard-b", accepted: 80 },
          { code: "yard-c", accepted: 49 },
        ],
      });

      const yardAVehicles = Array.from({ length: 150 }, (_, i) =>
        makeVehicle("autorecycler", "yard-a", "3ARAA", i + 1, arrivalIso),
      );

      const yardBVehicles = Array.from({ length: 80 }, (_, i) =>
        makeVehicle("autorecycler", "yard-b", "3ARBB", i + 1, arrivalIso),
      );

      const yardCVehicles = Array.from({ length: 49 }, (_, i) =>
        makeVehicle("autorecycler", "yard-c", "3ARCC", i + 1, arrivalIso),
      );

      // Day 1: publish all three yards cleanly.
      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day1,
        runId: "2day-d1",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 279,
              processed: 279,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yardAVehicles, ...yardBVehicles, ...yardCVehicles],
              yards: [
                makeYard("autorecycler", "yard-a"),
                makeYard("autorecycler", "yard-b"),
                makeYard("autorecycler", "yard-c"),
              ],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");
      yield* backdateCommittedAt("autorecycler", day1, day1Ms + 1_000);

      // Day 2: yard-b drops 80 -> 0 (prior >= 50 -> preserved & flagged),
      // yard-c drops 49 -> 10 (prior < 50 -> NOT blocked, accepted!).
      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));
      const alerts: YardDropPreservedAlert[] = [];
      const diagnostics: RunDiagnostics[] = [];

      const zeroBRunner: ChunkRunner = {
        runChunk: () =>
          Effect.succeed({
            source: "autorecycler",
            status: "complete",
            terminal: true,
            cursor: { done: true },
            pagesProcessed: 1,
            raw: 160,
            processed: 160,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: [...yardAVehicles, ...yardCVehicles.slice(0, 10)],
            yards: [
              makeYard("autorecycler", "yard-a"),
              makeYard("autorecycler", "yard-b"),
              makeYard("autorecycler", "yard-c"),
            ],
            observedVins: [],
            errors: [],
          }),
      };

      const d2 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day2,
        runId: "2day-d2",
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
        onDiagnostics: (record) =>
          Effect.sync(() => {
            diagnostics.push(record);
          }),
        runner: zeroBRunner,
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2).toMatchObject({
        status: "published",
        accepted: 160,
        yards: 2,
      });
      // yard-b kept all 80 live cars with zero departures; yard-c accepted 10 (prior < 50).
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(80);
      expect(yield* liveCountForYard("autorecycler", "yard-c")).toBe(10);

      const [departuresB] = yield* sql<{ n: number }>`SELECT count(*)::integer AS n
        FROM inventory.vehicle_departure
        WHERE source='autorecycler' AND location_code='yard-b'`;

      expect(departuresB?.n).toBe(0);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        source: "autorecycler",
        yard: "yard-b",
        day: day2,
        priorAccepted: 80,
        observedCount: 0,
        dropPercent: 100,
      });
      expect(diagnostics[0]?.preservedYards).toContain("yard-b");
      yield* backdateCommittedAt("autorecycler", day2, day2Ms + 1_000);

      // Same-day republish on Day 2 MUST NOT confirm yard-b and MUST NOT re-emit ops alert.
      yield* TestClock.setTime(day2Ms + 3_600_000).pipe(Effect.provideService(Clock.Clock, clock));

      const d2Retry = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day2,
        runId: "2day-d2-retry",
        republish: true,
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
        runner: zeroBRunner,
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2Retry).toMatchObject({
        status: "published",
        accepted: 160,
        yards: 2,
      });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(80);
      expect(alerts).toHaveLength(1);
      yield* backdateCommittedAt("autorecycler", day2, day2Ms + 3_601_000);

      // Day 3 failed/incomplete read MUST NOT confirm yard-b or clear its flag.
      yield* TestClock.setTime(day3Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d3Failed = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day3,
        runId: "2day-d3-failed",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "failed",
              terminal: false,
              cursor: null,
              pagesProcessed: 0,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: ["Upstream timeout"],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d3Failed.status).toBe("held");
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(80);

      const flagsAfterFailed = yield* r2.yardDropGuardStore.load("autorecycler");
      expect(flagsAfterFailed["yard-b"]?.flaggedDay).toBe(day2);

      // Day 3 clean complete read STILL at 0 -> confirmed on 2nd separate UTC day -> accepted & flag cleared!
      yield* TestClock.setTime(day3Ms + 7_500_000).pipe(Effect.provideService(Clock.Clock, clock));

      const d3Confirmed = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day3,
        runId: "2day-d3-confirmed",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: zeroBRunner,
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d3Confirmed).toMatchObject({
        status: "published",
        accepted: 160,
        yards: 3,
      });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(0);
      expect(yield* r2.yardDropGuardStore.load("autorecycler")).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("per-yard drop guard clears flag on recovery (exact 60% boundary) and compares against last accepted count across preservation gaps", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const clock = yield* TestClock.make();
      const r2 = createMockR2();
      const day1 = "2026-12-22";
      const day2 = "2026-12-23";
      const day3 = "2026-12-24";
      const day4 = "2026-12-25";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const day2Ms = Date.parse(`${day2}T10:00:00Z`);
      const day3Ms = Date.parse(`${day3}T10:00:00Z`);
      const day4Ms = Date.parse(`${day4}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "autorecycler",
        runId: "ar-rec-seed",
        publishedAt: day1Ms - 86_400_000,
        accepted: 250,
        sha256: "d".repeat(64),
        yards: [
          { code: "yard-a", accepted: 150 },
          { code: "yard-b", accepted: 100 },
        ],
      });

      const yardAVehicles = Array.from({ length: 150 }, (_, i) =>
        makeVehicle("autorecycler", "yard-a", "4ARAA", i + 1, arrivalIso),
      );

      const yardBVehicles = Array.from({ length: 100 }, (_, i) =>
        makeVehicle("autorecycler", "yard-b", "4ARBB", i + 1, arrivalIso),
      );

      // Day 1: clean publish (yard-b = 100).
      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day1,
        runId: "rec-d1",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 250,
              processed: 250,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yardAVehicles, ...yardBVehicles],
              yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-b")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");
      yield* backdateCommittedAt("autorecycler", day1, day1Ms + 1_000);

      // Day 2: connector preserves yard-b (so yesterday had NO accepted row for yard-b).
      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d2 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day2,
        runId: "rec-d2",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true, preserved: ["yard-b"] },
              pagesProcessed: 1,
              raw: 150,
              processed: 150,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: yardAVehicles,
              yards: [makeYard("autorecycler", "yard-a")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2).toMatchObject({ status: "published", accepted: 150, yards: 1 });
      // Connector preservation is NOT a clean drop flag!
      expect(yield* r2.yardDropGuardStore.load("autorecycler")).toEqual({});
      yield* backdateCommittedAt("autorecycler", day2, day2Ms + 1_000);

      // Day 3: yard-b returns 20 vehicles -> compared against its LAST ACCEPTED count (100 from Day 1,
      // NOT Day 2's preserved 0!) -> 80% drop -> preserved & flagged on Day 3!
      yield* TestClock.setTime(day3Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d3 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day3,
        runId: "rec-d3",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 170,
              processed: 170,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yardAVehicles, ...yardBVehicles.slice(0, 20)],
              yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-b")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d3).toMatchObject({ status: "published", accepted: 150, yards: 1 });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(100);
      expect((yield* r2.yardDropGuardStore.load("autorecycler"))["yard-b"]?.flaggedDay).toBe(day3);
      yield* backdateCommittedAt("autorecycler", day3, day3Ms + 1_000);

      // Day 4: yard-b recovers to exactly 40 vehicles (60.0% drop, NOT > 60%) -> accepted and flag cleared!
      yield* TestClock.setTime(day4Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d4 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day4,
        runId: "rec-d4",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 190,
              processed: 190,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yardAVehicles, ...yardBVehicles.slice(0, 40)],
              yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-b")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d4).toMatchObject({ status: "published", accepted: 190, yards: 2 });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(40);
      expect(yield* r2.yardDropGuardStore.load("autorecycler")).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("single-yard source dropping >60% preserves live inventory, saves Day 1 flag, and emits ops alert instead of wiping", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const clock = yield* TestClock.make();
      const r2 = createMockR2();
      const day1 = "2026-12-24";
      const day2 = "2026-12-25";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const day2Ms = Date.parse(`${day2}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "aero-seed-0",
        publishedAt: day1Ms - 86_400_000,
        accepted: 100,
        sha256: "e".repeat(64),
        yards: [{ code: "chicago", accepted: 100 }],
      });

      const chicagoVehicles = Array.from({ length: 100 }, (_, i) =>
        makeVehicle("aero", "chicago", "5AERO", i + 1, arrivalIso),
      );

      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "aero",
        day: day1,
        runId: "aero-d1",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "aero",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 100,
              processed: 100,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: chicagoVehicles,
              yards: [makeYard("aero", "chicago")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");
      expect(yield* liveCountForYard("aero", "chicago")).toBe(100);
      yield* backdateCommittedAt("aero", day1, day1Ms + 1_000);

      // Day 2: chicago drops 100 -> 30 (70% drop > 60%) -> all yards preserved -> rejected without wiping!
      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));
      const alerts: YardDropPreservedAlert[] = [];

      const d2 = yield* runSourceDailyIngestion({
        source: "aero",
        day: day2,
        runId: "aero-d2",
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "aero",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 30,
              processed: 30,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: chicagoVehicles.slice(0, 30),
              yards: [makeYard("aero", "chicago")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2.status).toBe("rejected");

      if (d2.status === "rejected") {
        expect(d2.error).toContain("per-yard drop guard");
      }

      expect(yield* liveCountForYard("aero", "chicago")).toBe(100);
      expect(alerts).toEqual([
        expect.objectContaining({
          source: "aero",
          yard: "chicago",
          day: day2,
          priorAccepted: 100,
          observedCount: 30,
          dropPercent: 70,
        }),
      ]);
      expect((yield* r2.yardDropGuardStore.load("aero")).chicago?.flaggedDay).toBe(day2);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
