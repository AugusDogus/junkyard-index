import { PgliteClient } from "@effect/sql-pglite";
import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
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
import { yardDropGuardThreshold as sharedYardDropGuardThreshold } from "../publication/yard-drop-guard.ts";
import {
  isYardDropTriggered,
  runSourceDailyIngestion,
  YARD_DROP_GUARD_CONFIRM_WINDOW_DAYS,
  YARD_DROP_GUARD_LARGE_CONFIRM_DAYS,
  YARD_DROP_GUARD_MIN_PRIOR,
  YARD_DROP_GUARD_SMALL_CONFIRM_DAYS,
  yardDropGuardThreshold,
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
  yield* addYardLastSeenAt;
  yield* addPackedSearchCards;
  yield* createDefaultCountReceipt;
  yield* createYardPoints;
  yield* verifyFromYardPoints;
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

test("per-yard drop guard enforces 3-day confirmation for prior >= 50, ignores non-zero drops for prior < 50, repeats ops alert each distinct held day, and rejects same-day or failed confirmations", async () => {
  expect(YARD_DROP_GUARD_MIN_PRIOR).toBe(50);
  expect(YARD_DROP_GUARD_LARGE_CONFIRM_DAYS).toBe(3);
  expect(YARD_DROP_GUARD_SMALL_CONFIRM_DAYS).toBe(2);
  expect(YARD_DROP_GUARD_CONFIRM_WINDOW_DAYS).toBe(7);

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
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
        runId: "ar-3day-seed",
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
        runId: "3day-d1",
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

      // Day 2 (Held Day 1 of 2): yard-b drops 80 -> 0 (prior >= 50 -> preserved & flagged),
      // yard-c drops 49 -> 10 (prior < 50, non-zero -> NOT blocked, accepted!).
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
        runId: "3day-d2",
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
        heldDays: 1,
        confirmationDaysRequired: 3,
        remainingDaysToConfirm: 2,
      });
      expect(alerts[0]?.reason).toContain("2 more separate clean UTC days");
      expect((yield* r2.yardDropGuardStore.load("autorecycler"))["yard-b"]?.flaggedDays).toEqual([
        day2,
      ]);
      expect(diagnostics[0]?.preservedYards).toContain("yard-b");
      yield* backdateCommittedAt("autorecycler", day2, day2Ms + 1_000);

      // Same-day republish on Day 2 MUST NOT advance day count and MUST NOT re-emit ops alert.
      yield* TestClock.setTime(day2Ms + 3_600_000).pipe(Effect.provideService(Clock.Clock, clock));

      const d2Retry = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day2,
        runId: "3day-d2-retry",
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

      // Day 3 failed/incomplete read MUST NOT count toward confirmation or emit an alert.
      yield* TestClock.setTime(day3Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d3Failed = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day3,
        runId: "3day-d3-failed",
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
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
      expect(alerts).toHaveLength(1);

      // Day 3 clean complete read (Held Day 2 of 2 for prior >= 50!): STILL preserved,
      // ops alert repeats for Day 3 with 1 remaining day to confirm.
      yield* TestClock.setTime(day3Ms + 7_500_000).pipe(Effect.provideService(Clock.Clock, clock));

      const d3Held = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day3,
        runId: "3day-d3-held",
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
        runner: zeroBRunner,
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d3Held).toMatchObject({
        status: "published",
        accepted: 160,
        yards: 2,
      });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(80);
      expect(alerts).toHaveLength(2);
      expect(alerts[1]).toMatchObject({
        source: "autorecycler",
        yard: "yard-b",
        day: day3,
        priorAccepted: 80,
        observedCount: 0,
        heldDays: 2,
        confirmationDaysRequired: 3,
        remainingDaysToConfirm: 1,
      });
      expect(alerts[1]?.reason).toContain("1 more separate clean UTC day");
      expect((yield* r2.yardDropGuardStore.load("autorecycler"))["yard-b"]?.flaggedDays).toEqual([
        day2,
        day3,
      ]);
      yield* backdateCommittedAt("autorecycler", day3, day3Ms + 7_501_000);

      // Day 4 clean complete read (3rd separate UTC day!) -> confirmed & accepted, flag cleared!
      yield* TestClock.setTime(day4Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d4Confirmed = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day4,
        runId: "3day-d4-confirmed",
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
        runner: zeroBRunner,
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d4Confirmed).toMatchObject({
        status: "published",
        accepted: 160,
        yards: 3,
      });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(0);
      expect(alerts).toHaveLength(2);
      expect(yield* r2.yardDropGuardStore.load("autorecycler")).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("small yard (6 cars, prior < 50) going to 0 is preserved on Day 1 while sibling yards publish, and accepted empty on Day 2", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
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
        runId: "small-zero-seed",
        publishedAt: day1Ms - 86_400_000,
        accepted: 156,
        sha256: "f".repeat(64),
        yards: [
          { code: "yard-a", accepted: 150 },
          { code: "yard-tiny", accepted: 6 },
        ],
      });

      const yardAVehicles = Array.from({ length: 150 }, (_, i) =>
        makeVehicle("autorecycler", "yard-a", "6ARAA", i + 1, arrivalIso),
      );

      const yardTinyVehicles = Array.from({ length: 6 }, (_, i) =>
        makeVehicle("autorecycler", "yard-tiny", "6ARTY", i + 1, arrivalIso),
      );

      // Day 1: publish both yards (yard-tiny = 6).
      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day1,
        runId: "small-d1",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 156,
              processed: 156,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yardAVehicles, ...yardTinyVehicles],
              yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-tiny")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");
      expect(yield* liveCountForYard("autorecycler", "yard-tiny")).toBe(6);
      yield* backdateCommittedAt("autorecycler", day1, day1Ms + 1_000);

      const emptyTinyRunner: ChunkRunner = {
        runChunk: () =>
          Effect.succeed({
            source: "autorecycler",
            status: "complete",
            terminal: true,
            cursor: { done: true },
            pagesProcessed: 1,
            raw: 150,
            processed: 150,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: yardAVehicles,
            yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-tiny")],
            observedVins: [],
            errors: [],
          }),
      };

      // Day 2: yard-tiny goes 6 -> 0 -> MUST be preserved by driver guard (not rejected by publishSourceCensus!),
      // yard-a publishes cleanly, and all 6 live cars in yard-tiny stay intact.
      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));
      const alerts: YardDropPreservedAlert[] = [];

      const d2 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day2,
        runId: "small-d2",
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
        runner: emptyTinyRunner,
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2).toMatchObject({
        status: "published",
        accepted: 150,
        yards: 1,
      });
      expect(yield* liveCountForYard("autorecycler", "yard-tiny")).toBe(6);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        source: "autorecycler",
        yard: "yard-tiny",
        day: day2,
        priorAccepted: 6,
        observedCount: 0,
        heldDays: 1,
        confirmationDaysRequired: 2,
        remainingDaysToConfirm: 1,
      });
      expect(alerts[0]?.reason).toContain("1 more separate clean UTC day");
      expect((yield* r2.yardDropGuardStore.load("autorecycler"))["yard-tiny"]?.flaggedDays).toEqual(
        [day2],
      );
      yield* backdateCommittedAt("autorecycler", day2, day2Ms + 1_000);

      // Day 3 (2nd separate clean UTC day for prior < 50): yard-tiny confirmed empty and accepted!
      yield* TestClock.setTime(day3Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d3 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day3,
        runId: "small-d3-confirmed",
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
        runner: emptyTinyRunner,
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d3).toMatchObject({
        status: "published",
        accepted: 150,
        yards: 2,
      });
      expect(yield* liveCountForYard("autorecycler", "yard-tiny")).toBe(0);
      expect(alerts).toHaveLength(1);
      expect(yield* r2.yardDropGuardStore.load("autorecycler")).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("restoring a yard whose last accepted count is 0 (Stricker repair: prior 0 -> observed 12,460) passes both guard and publishSourceCensus cleanly", async () => {
  expect(isYardDropTriggered(0, 12_460)).toBe(false);
  expect(isYardDropTriggered(0, 0)).toBe(false);
  expect(isYardDropTriggered(6, 0)).toBe(true);
  expect(isYardDropTriggered(49, 10)).toBe(false);
  expect(isYardDropTriggered(50, 20)).toBe(false);
  expect(isYardDropTriggered(50, 19)).toBe(true);

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const clock = yield* TestClock.make();
      const r2 = createMockR2();
      const day1 = "2026-12-23";
      const day2 = "2026-12-24";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const day2Ms = Date.parse(`${day2}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "autorecycler",
        runId: "restore-seed-0",
        publishedAt: day1Ms - 86_400_000,
        accepted: 150,
        sha256: "1".repeat(64),
        yards: [
          { code: "yard-a", accepted: 150 },
          { code: "yard-restored", accepted: 0 },
        ],
      });

      const yardAVehicles = Array.from({ length: 150 }, (_, i) =>
        makeVehicle("autorecycler", "yard-a", "7ARAA", i + 1, arrivalIso),
      );

      const restoredVehicles = Array.from({ length: 120 }, (_, i) =>
        makeVehicle("autorecycler", "yard-restored", "7ARRS", i + 1, arrivalIso),
      );

      // Day 1: yard-restored has prior = 0 and returns 0 (stays 0 cleanly).
      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day1,
        runId: "restore-d1",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 150,
              processed: 150,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: yardAVehicles,
              yards: [
                makeYard("autorecycler", "yard-a"),
                makeYard("autorecycler", "yard-restored"),
              ],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1).toMatchObject({ status: "published", accepted: 150, yards: 2 });
      yield* backdateCommittedAt("autorecycler", day1, day1Ms + 1_000);

      // Day 2: yard-restored comes back with inventory from prior = 0 -> accepted cleanly with zero alerts!
      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));
      const alerts: YardDropPreservedAlert[] = [];

      const d2 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day2,
        runId: "restore-d2",
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 270,
              processed: 270,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yardAVehicles, ...restoredVehicles],
              yards: [
                makeYard("autorecycler", "yard-a"),
                makeYard("autorecycler", "yard-restored"),
              ],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2).toMatchObject({ status: "published", accepted: 270, yards: 2 });
      expect(yield* liveCountForYard("autorecycler", "yard-restored")).toBe(120);
      expect(alerts).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("per-yard drop guard clears flag on recovery (exact 3-day 30% boundary) and compares against last accepted count across preservation gaps", async () => {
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
      expect((yield* r2.yardDropGuardStore.load("autorecycler"))["yard-b"]?.flaggedDays).toEqual([
        day3,
      ]);
      yield* backdateCommittedAt("autorecycler", day3, day3Ms + 1_000);

      // Day 4 (3 days after Day 1's last publish -> 30% threshold): yard-b recovers to
      // exactly 70 vehicles (30.0% drop, NOT > 30%) -> accepted and flag cleared!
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
              raw: 220,
              processed: 220,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yardAVehicles, ...yardBVehicles.slice(0, 70)],
              yards: [makeYard("autorecycler", "yard-a"), makeYard("autorecycler", "yard-b")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d4).toMatchObject({ status: "published", accepted: 220, yards: 2 });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(70);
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
      expect((yield* r2.yardDropGuardStore.load("aero")).chicago?.flaggedDays).toEqual([day2]);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("keptYards avoids false >60% drop-guard triggers without counting kept cars as observed, catches genuine >60% drops on confirmed+kept, and holds only the yard over 30%", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const clock = yield* TestClock.make();
      const r2 = createMockR2();
      const day1 = "2026-12-24";
      const day2 = "2026-12-25";
      const day3 = "2026-12-26";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const day2Ms = Date.parse(`${day2}T10:00:00Z`);
      const day3Ms = Date.parse(`${day3}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "row52",
        runId: "r52-seed",
        publishedAt: day1Ms - 86_400_000,
        accepted: 10_200,
        sha256: "f".repeat(64),
        yards: [
          { code: "Y1", accepted: 100 },
          { code: "Y2", accepted: 10_100 },
        ],
      });

      const y1Vehicles = Array.from({ length: 100 }, (_, i) =>
        makeVehicle("row52", "Y1", "5KPY1", i + 1, arrivalIso),
      );

      const y2Vehicles = Array.from({ length: 10_100 }, (_, i) =>
        makeVehicle("row52", "Y2", "5KPY2", i + 1, arrivalIso),
      );

      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "row52",
        day: day1,
        runId: "r52-d1",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "row52",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 10_200,
              processed: 10_200,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...y1Vehicles, ...y2Vehicles],
              yards: [makeYard("row52", "Y1"), makeYard("row52", "Y2")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");

      const [y1Day1Row] = yield* sql<{ last_seen_at: number }>`
        SELECT last_seen_at::float8 AS last_seen_at FROM inventory.vehicle
        WHERE source = 'row52' AND location_code = 'Y1' LIMIT 1`;

      const day1SeenAt = y1Day1Row?.last_seen_at ?? 0;
      expect(day1SeenAt).toBeGreaterThan(0);
      yield* backdateCommittedAt("row52", day1, day1Ms + 1_000);

      // Day 2 (1 day after Day 1 -> 20% threshold): Y1 has 60 confirmed + 20 kept = 80 effective
      // (20% drop <= 20%, 20/80 = 25% <= 30%). Confirmed alone (60) would look like a 40% drop > 20%,
      // so drop guard must count confirmed + kept!
      const y1KeptSlice = y1Vehicles.slice(60, 80);
      const [firstKept, ...restKept] = y1KeptSlice.map((v) => ({ vin: v.vin, reason: "partial" }));

      if (!firstKept) throw new Error("Expected kept vehicles");

      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d2 = yield* runSourceDailyIngestion({
        source: "row52",
        day: day2,
        runId: "r52-d2",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "row52",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 10_160,
              processed: 10_160,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...y1Vehicles.slice(0, 60), ...y2Vehicles],
              yards: [makeYard("row52", "Y1"), makeYard("row52", "Y2")],
              keptYards: [{ code: "Y1", vehicles: [firstKept, ...restKept] }],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2.status).toBe("published");

      if (d2.status === "published") {
        expect(d2.observed).toBe(10_160);
        expect(d2.accepted).toBe(10_160);
      }

      expect(yield* liveCountForYard("row52", "Y1")).toBe(80);

      const keptDates = yield* sql<{
        last_seen_at: number;
        kept_last_seen_at: number | null;
        effective_last_seen_at: number;
      }>`
        SELECT v.last_seen_at::float8 AS last_seen_at,
          v.kept_last_seen_at::float8 AS kept_last_seen_at,
          (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at
        FROM inventory.vehicle v
        JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
        WHERE v.vin IN (SELECT jsonb_array_elements_text(${JSON.stringify(y1KeptSlice.map((v) => v.vin))}::jsonb))`;

      const [confirmedRow] = yield* sql<{
        last_seen_at: number;
        effective_last_seen_at: number;
      }>`
        SELECT v.last_seen_at::float8 AS last_seen_at,
          (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at
        FROM inventory.vehicle v
        JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
        WHERE v.vin = ${y1Vehicles[0]?.vin ?? ""}`;

      expect(keptDates).toHaveLength(20);
      expect(
        keptDates.every(
          (row) =>
            row.last_seen_at === day1SeenAt &&
            row.kept_last_seen_at === day1SeenAt &&
            row.effective_last_seen_at === day1SeenAt,
        ),
      ).toBe(true);
      expect(confirmedRow?.last_seen_at).toBe(day1SeenAt);
      expect(confirmedRow?.effective_last_seen_at ?? 0).toBeGreaterThan(day1SeenAt);
      yield* backdateCommittedAt("row52", day2, day2Ms + 1_000);

      // Day 3: Y1 has 40 confirmed + 20 kept = 60 effective -> 33.3% kept > 30% cap -> holds ONLY Y1 while Y2 publishes!
      const overSlice = y1Vehicles.slice(40, 60);
      const [firstOver, ...restOver] = overSlice.map((v) => ({ vin: v.vin, reason: "partial" }));

      if (!firstOver) throw new Error("Expected over-cap kept vehicles");

      yield* TestClock.setTime(day3Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d3 = yield* runSourceDailyIngestion({
        source: "row52",
        day: day3,
        runId: "r52-d3",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "row52",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 10_140,
              processed: 10_140,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...y1Vehicles.slice(0, 40), ...y2Vehicles],
              yards: [makeYard("row52", "Y1"), makeYard("row52", "Y2")],
              keptYards: [{ code: "Y1", vehicles: [firstOver, ...restOver] }],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d3.status).toBe("published");

      if (d3.status === "published") {
        expect(d3.accepted).toBe(10_100);
      }

      // Y1 was preserved intact (80 live cars untouched), Y2 published cleanly.
      expect(yield* liveCountForYard("row52", "Y1")).toBe(80);
      expect(yield* liveCountForYard("row52", "Y2")).toBe(10_100);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

test("genuine >60% drop even after counting confirmed + kept is still held by drop guard", async () => {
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
        runId: "aero-seed-kept-drop",
        publishedAt: day1Ms - 86_400_000,
        accepted: 100,
        sha256: "9".repeat(64),
        yards: [{ code: "chicago", accepted: 100 }],
      });

      const vehicles = Array.from({ length: 100 }, (_, i) =>
        makeVehicle("aero", "chicago", "5KPDR", i + 1, arrivalIso),
      );

      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d1 = yield* runSourceDailyIngestion({
        source: "aero",
        day: day1,
        runId: "aero-kd1",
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
              vehicles,
              yards: [makeYard("aero", "chicago")],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1.status).toBe("published");
      yield* backdateCommittedAt("aero", day1, day1Ms + 1_000);

      // Day 2: 28 confirmed + 11 kept = 39 effective (28.2% kept <= 30%, 61% drop > 60%) -> held!
      const keptSlice = vehicles.slice(28, 39);
      const [first, ...rest] = keptSlice.map((v) => ({ vin: v.vin, reason: "partial" }));

      if (!first) throw new Error("Expected kept slice");

      yield* TestClock.setTime(day2Ms).pipe(Effect.provideService(Clock.Clock, clock));

      const d2 = yield* runSourceDailyIngestion({
        source: "aero",
        day: day2,
        runId: "aero-kd2",
        yardDropGuardStore: r2.yardDropGuardStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "aero",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 28,
              processed: 28,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: vehicles.slice(0, 28),
              yards: [makeYard("aero", "chicago")],
              keptYards: [{ code: "chicago", vehicles: [first, ...rest] }],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d2.status).toBe("rejected");
      expect(yield* liveCountForYard("aero", "chicago")).toBe(100);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("yardDropGuardThreshold and isYardDropTriggered scale from 20% at 1 day by 5% per day up to 60% at 9+ days and fall back to 60% when timestamp is missing", () => {
  expect(yardDropGuardThreshold).toBe(sharedYardDropGuardThreshold);
  const dayMs = 86_400_000;
  const publishedAt = Date.parse("2026-12-10T10:00:00Z");

  // Same-day / sub-day elapsed clamps to 1 day (20%).
  expect(yardDropGuardThreshold(publishedAt + 2 * 3_600_000, publishedAt)).toEqual({
    daysSinceLastPublish: 1,
    maxDropPercent: 20,
    maxDropRatio: 0.2,
  });
  // 1 day -> 20%
  expect(yardDropGuardThreshold(publishedAt + dayMs, publishedAt)).toEqual({
    daysSinceLastPublish: 1,
    maxDropPercent: 20,
    maxDropRatio: 0.2,
  });
  // 2 days -> 25%
  expect(yardDropGuardThreshold(publishedAt + 2 * dayMs, publishedAt)).toEqual({
    daysSinceLastPublish: 2,
    maxDropPercent: 25,
    maxDropRatio: 0.25,
  });
  // 5 days -> 40%
  expect(yardDropGuardThreshold(publishedAt + 5 * dayMs, publishedAt)).toEqual({
    daysSinceLastPublish: 5,
    maxDropPercent: 40,
    maxDropRatio: 0.4,
  });
  // 9 days -> 60% cap
  expect(yardDropGuardThreshold(publishedAt + 9 * dayMs, publishedAt)).toEqual({
    daysSinceLastPublish: 9,
    maxDropPercent: 60,
    maxDropRatio: 0.6,
  });
  // 14 days -> still capped at 60%
  expect(yardDropGuardThreshold(publishedAt + 14 * dayMs, publishedAt)).toEqual({
    daysSinceLastPublish: 14,
    maxDropPercent: 60,
    maxDropRatio: 0.6,
  });

  // Missing/unavailable prior publish timestamp falls back to 60% cap.
  for (const missing of [null, undefined, 0, Number.NaN]) {
    expect(yardDropGuardThreshold(publishedAt + dayMs, missing)).toEqual({
      daysSinceLastPublish: null,
      maxDropPercent: 60,
      maxDropRatio: 0.6,
    });
  }

  // Exact boundary checks (strictly greater than threshold triggers).
  expect(isYardDropTriggered(100, 80, 1)).toBe(false);
  expect(isYardDropTriggered(100, 79, 1)).toBe(true);
  expect(isYardDropTriggered(100, 75, 2)).toBe(false);
  expect(isYardDropTriggered(100, 74, 2)).toBe(true);
  expect(isYardDropTriggered(100, 60, 5)).toBe(false);
  expect(isYardDropTriggered(100, 59, 5)).toBe(true);
  expect(isYardDropTriggered(100, 40, 9)).toBe(false);
  expect(isYardDropTriggered(100, 39, 9)).toBe(true);
  expect(isYardDropTriggered(100, 40, 14)).toBe(false);
  expect(isYardDropTriggered(100, 39, 14)).toBe(true);
  expect(isYardDropTriggered(100, 40, null)).toBe(false);
  expect(isYardDropTriggered(100, 39, null)).toBe(true);
  expect(isYardDropTriggered(49, 10, 1)).toBe(false);
  expect(isYardDropTriggered(6, 0, 1)).toBe(true);
});

test("per-yard drop guard scales threshold by days since last publish (1d 20%, 2d 25%, 5d 40%, 9+d 60% cap), confirms over separate days, and clears hold on recovery", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const clock = yield* TestClock.make();
      const r2 = createMockR2();
      const day1 = "2026-12-10";
      const day2 = "2026-12-11";
      const day3 = "2026-12-12";
      const day6 = "2026-12-15";
      const day10 = "2026-12-19";
      const day11 = "2026-12-20";
      const day12 = "2026-12-21";
      const ms = (day: string) => Date.parse(`${day}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "autorecycler",
        runId: "scale-seed",
        publishedAt: ms(day1) - 86_400_000,
        accepted: 700,
        sha256: "2".repeat(64),
        yards: [
          { code: "yard-a", accepted: 400 },
          { code: "yard-b", accepted: 100 },
          { code: "yard-c", accepted: 100 },
          { code: "yard-d", accepted: 100 },
        ],
      });

      const yA = Array.from({ length: 400 }, (_, i) =>
        makeVehicle("autorecycler", "yard-a", "8ARAA", i + 1, arrivalIso),
      );

      const yB = Array.from({ length: 100 }, (_, i) =>
        makeVehicle("autorecycler", "yard-b", "8ARBB", i + 1, arrivalIso),
      );

      const yC = Array.from({ length: 100 }, (_, i) =>
        makeVehicle("autorecycler", "yard-c", "8ARCC", i + 1, arrivalIso),
      );

      const yD = Array.from({ length: 100 }, (_, i) =>
        makeVehicle("autorecycler", "yard-d", "8ARDD", i + 1, arrivalIso),
      );

      const allYards = [
        makeYard("autorecycler", "yard-a"),
        makeYard("autorecycler", "yard-b"),
        makeYard("autorecycler", "yard-c"),
        makeYard("autorecycler", "yard-d"),
      ];

      const runDay = (
        day: string,
        runId: string,
        counts: { b: number; c: number; d: number; preserved?: readonly string[] },
        opts?: { republish?: boolean; alerts?: YardDropPreservedAlert[] },
      ) =>
        Effect.gen(function* () {
          const vehicles = [
            ...yA,
            ...yB.slice(0, counts.b),
            ...yC.slice(0, counts.c),
            ...yD.slice(0, counts.d),
          ];

          const preserved = new Set(counts.preserved ?? []);
          const yards = allYards.filter((y) => !preserved.has(y.code));

          return yield* runSourceDailyIngestion({
            source: "autorecycler",
            day,
            runId,
            republish: opts?.republish ?? false,
            yardDropGuardStore: r2.yardDropGuardStore,
            onYardDropPreserved: (alert) =>
              Effect.sync(() => {
                opts?.alerts?.push(alert);
              }),
            runner: {
              runChunk: () =>
                Effect.succeed({
                  source: "autorecycler",
                  status: "complete",
                  terminal: true,
                  cursor: counts.preserved
                    ? { done: true, preserved: counts.preserved }
                    : { done: true },
                  pagesProcessed: 1,
                  raw: vehicles.length,
                  processed: vehicles.length,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles,
                  yards,
                  observedVins: [],
                  errors: [],
                }),
            },
          }).pipe(Effect.provideService(Clock.Clock, clock));
        });

      // Day 1: clean publish of all 4 yards.
      yield* TestClock.setTime(ms(day1)).pipe(Effect.provideService(Clock.Clock, clock));
      expect((yield* runDay(day1, "sc-d1", { b: 100, c: 100, d: 100 })).status).toBe("published");
      yield* backdateCommittedAt("autorecycler", day1, ms(day1) + 1_000);

      // Day 2 (+1 day -> 20%): yard-b at 79 (21% > 20%) is held; yard-c and yard-d stay preserved by connector.
      yield* TestClock.setTime(ms(day2)).pipe(Effect.provideService(Clock.Clock, clock));
      const alerts2: YardDropPreservedAlert[] = [];

      const d2 = yield* runDay(
        day2,
        "sc-d2",
        { b: 79, c: 0, d: 0, preserved: ["yard-c", "yard-d"] },
        { alerts: alerts2 },
      );

      expect(d2).toMatchObject({ status: "published", accepted: 400, yards: 1 });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(100);
      expect(alerts2).toHaveLength(1);
      expect(alerts2[0]?.reason).toContain("threshold >20% after 1 day since last publish");
      expect((yield* r2.yardDropGuardStore.load("autorecycler"))["yard-b"]?.flaggedDays).toEqual([
        day2,
      ]);
      yield* backdateCommittedAt("autorecycler", day2, ms(day2) + 1_000);

      // Day 3 (+2 days -> 25%): yard-b at 74 (26% > 25%) is STILL held (held day 2 of 2).
      yield* TestClock.setTime(ms(day3)).pipe(Effect.provideService(Clock.Clock, clock));
      const alerts3: YardDropPreservedAlert[] = [];

      const d3 = yield* runDay(
        day3,
        "sc-d3",
        { b: 74, c: 0, d: 0, preserved: ["yard-c", "yard-d"] },
        { alerts: alerts3 },
      );

      expect(d3).toMatchObject({ status: "published", accepted: 400, yards: 1 });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(100);
      expect(alerts3).toHaveLength(1);
      expect(alerts3[0]?.reason).toContain("threshold >25% after 2 days since last publish");
      expect((yield* r2.yardDropGuardStore.load("autorecycler"))["yard-b"]?.flaggedDays).toEqual([
        day2,
        day3,
      ]);
      yield* backdateCommittedAt("autorecycler", day3, ms(day3) + 1_000);

      // Same-day republish on Day 3 (+2 days -> 25%): yard-b recovers to 75 (25% <= 25%) -> accepted & flag cleared!
      yield* TestClock.setTime(ms(day3) + 3_600_000).pipe(
        Effect.provideService(Clock.Clock, clock),
      );

      const d3Recover = yield* runDay(
        day3,
        "sc-d3-recover",
        { b: 75, c: 0, d: 0, preserved: ["yard-c", "yard-d"] },
        { republish: true },
      );

      expect(d3Recover).toMatchObject({ status: "published", accepted: 475, yards: 2 });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(75);
      expect(yield* r2.yardDropGuardStore.load("autorecycler")).toEqual({});
      yield* backdateCommittedAt("autorecycler", day3, ms(day3) + 3_601_000);

      // Day 6 (+5 days since Day 1 -> 40%): yard-c at 60 (40% <= 40%) passes; yard-d at 59 (41% > 40%) is held!
      yield* TestClock.setTime(ms(day6)).pipe(Effect.provideService(Clock.Clock, clock));
      const alerts6: YardDropPreservedAlert[] = [];

      const d6 = yield* runDay(day6, "sc-d6", { b: 75, c: 60, d: 59 }, { alerts: alerts6 });

      expect(d6).toMatchObject({ status: "published", accepted: 535, yards: 3 });
      expect(yield* liveCountForYard("autorecycler", "yard-c")).toBe(60);
      expect(yield* liveCountForYard("autorecycler", "yard-d")).toBe(100);
      expect(alerts6).toHaveLength(1);
      expect(alerts6[0]?.yard).toBe("yard-d");
      expect(alerts6[0]?.reason).toContain("threshold >40% after 5 days since last publish");
      yield* backdateCommittedAt("autorecycler", day6, ms(day6) + 1_000);

      // Day 10 (+9 days since Day 1 -> 60% cap): yard-d at 39 (61% > 60%) is held (day 2 of 2).
      yield* TestClock.setTime(ms(day10)).pipe(Effect.provideService(Clock.Clock, clock));
      const alerts10: YardDropPreservedAlert[] = [];

      const d10 = yield* runDay(day10, "sc-d10", { b: 75, c: 60, d: 39 }, { alerts: alerts10 });

      expect(d10).toMatchObject({ status: "published", accepted: 535, yards: 3 });
      expect(yield* liveCountForYard("autorecycler", "yard-d")).toBe(100);
      expect(alerts10).toHaveLength(1);
      expect(alerts10[0]?.reason).toContain("threshold >60% after 9 days since last publish");
      expect((yield* r2.yardDropGuardStore.load("autorecycler"))["yard-d"]?.flaggedDays).toEqual([
        day6,
        day10,
      ]);
      yield* backdateCommittedAt("autorecycler", day10, ms(day10) + 1_000);

      // Day 11 (+10 days -> still 60% cap): yard-d at 40 (60% <= 60%) recovers and clears hold!
      yield* TestClock.setTime(ms(day11)).pipe(Effect.provideService(Clock.Clock, clock));

      const d11 = yield* runDay(day11, "sc-d11", { b: 75, c: 60, d: 40 });
      expect(d11).toMatchObject({ status: "published", accepted: 575, yards: 4 });
      expect(yield* liveCountForYard("autorecycler", "yard-d")).toBe(40);
      expect(yield* r2.yardDropGuardStore.load("autorecycler")).toEqual({});
      yield* backdateCommittedAt("autorecycler", day11, ms(day11) + 1_000);

      // Confirm 3-day multi-day confirmation works on a 1-day-scaled drop (yard-b: 75 -> 50 = 33.3% > 20%).
      // Day 12 (+1d), Day 13 (+2d), Day 14 (+3d): held on Day 12 and Day 13, confirmed on Day 14!
      const day13 = "2026-12-22";
      const day14 = "2026-12-23";
      yield* TestClock.setTime(ms(day12)).pipe(Effect.provideService(Clock.Clock, clock));
      const d12 = yield* runDay(day12, "sc-d12", { b: 50, c: 60, d: 40 });
      expect(d12).toMatchObject({ status: "published", accepted: 500, yards: 3 });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(75);
      yield* backdateCommittedAt("autorecycler", day12, ms(day12) + 1_000);

      yield* TestClock.setTime(ms(day13)).pipe(Effect.provideService(Clock.Clock, clock));
      const d13 = yield* runDay(day13, "sc-d13", { b: 50, c: 60, d: 40 });
      expect(d13).toMatchObject({ status: "published", accepted: 500, yards: 3 });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(75);
      yield* backdateCommittedAt("autorecycler", day13, ms(day13) + 1_000);

      yield* TestClock.setTime(ms(day14)).pipe(Effect.provideService(Clock.Clock, clock));
      const d14 = yield* runDay(day14, "sc-d14", { b: 50, c: 60, d: 40 });
      expect(d14).toMatchObject({ status: "published", accepted: 550, yards: 4 });
      expect(yield* liveCountForYard("autorecycler", "yard-b")).toBe(50);
      expect(yield* r2.yardDropGuardStore.load("autorecycler")).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

test("bootstrapped yard with no prior committed publish timestamp falls back to 60% drop threshold", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const clock = yield* TestClock.make();
      const r2 = createMockR2();
      const day1 = "2026-12-24";
      const day1Ms = Date.parse(`${day1}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "autorecycler",
        runId: "boot-fallback-seed",
        publishedAt: day1Ms - 86_400_000,
        accepted: 350,
        sha256: "3".repeat(64),
        yards: [
          { code: "yard-a", accepted: 150 },
          { code: "yard-boot-ok", accepted: 100 },
          { code: "yard-boot-drop", accepted: 100 },
        ],
      });

      const yA = Array.from({ length: 150 }, (_, i) =>
        makeVehicle("autorecycler", "yard-a", "9ARAA", i + 1, arrivalIso),
      );

      const yOk = Array.from({ length: 40 }, (_, i) =>
        makeVehicle("autorecycler", "yard-boot-ok", "9AROK", i + 1, arrivalIso),
      );

      const yDrop = Array.from({ length: 39 }, (_, i) =>
        makeVehicle("autorecycler", "yard-boot-drop", "9ARDR", i + 1, arrivalIso),
      );

      yield* TestClock.setTime(day1Ms).pipe(Effect.provideService(Clock.Clock, clock));
      const alerts: YardDropPreservedAlert[] = [];

      const d1 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: day1,
        runId: "boot-d1",
        yardDropGuardStore: r2.yardDropGuardStore,
        onYardDropPreserved: (alert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 229,
              processed: 229,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [...yA, ...yOk, ...yDrop],
              yards: [
                makeYard("autorecycler", "yard-a"),
                makeYard("autorecycler", "yard-boot-ok"),
                makeYard("autorecycler", "yard-boot-drop"),
              ],
              observedVins: [],
              errors: [],
            }),
        },
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(d1).toMatchObject({ status: "published", accepted: 190, yards: 2 });
      expect(yield* liveCountForYard("autorecycler", "yard-boot-ok")).toBe(40);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        yard: "yard-boot-drop",
        priorAccepted: 100,
        observedCount: 39,
      });
      expect(alerts[0]?.reason).toContain("threshold >60% with prior >=50");
      expect(alerts[0]?.reason).not.toContain("since last publish");
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
