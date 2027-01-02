import { PgliteClient } from "@effect/sql-pglite";
import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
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
import { seedMichigantruckCensusBaseline } from "../migrations/michigantruck-census-baseline.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { reconcileYardInventory } from "../publication/reconcile-yard.ts";
import {
  previousSourceCensus,
  previousSourceYardCounts,
  seedSourceCensusBaseline,
} from "../publication/baseline.ts";
import { resumeDaysForSource } from "../ingestion-worker.ts";
import { runSourceDailyIngestion, type TerminalSourceFailure } from "./census-driver.ts";
import { ChunkRunnerError, containerChunkRunner, type ChunkRunner } from "./container-client.ts";
import { type ChunkResponse, type KernelUsageEvent, UNPLACED_LOCATION } from "./contracts.ts";
import { listSourceDays } from "./day-store.ts";
import { KernelPendingChunk } from "./kernel-pending-chunk.ts";
import {
  clearProgressCheckpoint,
  deleteBucketKeys,
  type HandoffBucket,
  type HandoffSnapshot,
  type KernelUsageLedgerReadResult,
  type ProgressCheckpoint,
  type ProgressCheckpointReadResult,
  readProgressCheckpoint,
  readStreamedVehiclePart,
  storeProgressCheckpoint,
  storeStreamedVehiclePart,
  type TerminalCursorRecord,
} from "./handoff-store.ts";
import {
  CHECKPOINT_RESUME_DELAY_MS,
  CHECKPOINT_RESUME_ERROR,
  CONTAINER_UNAVAILABLE_COOLDOWN_MS,
  dueSources,
  EXPIRED_LIFETIME_RESTART_ERROR,
  EXTERNAL_FAILURE_ALERT_THRESHOLD,
  formatCheckpointCooldownError,
  formatContainerUnavailableCooldownError,
  formatStorageUnavailableCooldownError,
  INTERNAL_RETRY_BACKOFF_MS,
  INTERNAL_RETRY_DELAY_MS,
  internalRetryDelayMs,
  isCheckpointResumeError,
  MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
  MAX_CONSECUTIVE_INTERNAL_RETRIES,
  MAX_CONTAINER_UNAVAILABLE_DEFERRALS,
  MAX_STORAGE_UNAVAILABLE_DEFERRALS,
  REFUSAL_RETRY_BASE_DELAY_MS,
  refusalRetryDelayMs,
  RETRY_DELAY_MS,
  retryDelayMsForDay,
  STORAGE_UNAVAILABLE_COOLDOWN_MS,
} from "./schedule.ts";
import { inProcessSaveWorker } from "./remote-save.fixtures.ts";
import { saveBesideDatabase } from "./remote-save.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

const NOW_MS = useIngestionTestClock();

const readMapCheckpoint = (
  checkpoints: ReadonlyMap<string, ProgressCheckpoint>,
  day: string,
  source: string,
): Effect.Effect<ProgressCheckpointReadResult> => {
  const checkpoint = checkpoints.get(`${day}:${source}`);

  return Effect.succeed(
    checkpoint === undefined ? { status: "missing" } : { status: "found", checkpoint },
  );
};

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
  yield* createSourceCensus;
  yield* createNativeYardDirectory;
  yield* createSourcePause;
  yield* createVehicleObservation;
  yield* createIngestionSourceDay;
  yield* addIngestionSourceDayFailedAttempts;
  yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
    VALUES(true, 1000, '["aviation"]'::jsonb, '[]'::jsonb, 'native')`;
  yield* seedSourceCensusBaseline({
    source: "aero",
    runId: "previous-aero",
    publishedAt: Date.now() - 86_400_000,
    accepted: 1100,
    sha256: "a".repeat(64),
    yards: [{ code: "chicago", accepted: 1100 }],
  });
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
}, 30_000);

test("rejects below-floor runs cleanly and honors paused sources", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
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
}, 30_000);

test("the Michigan Truck baseline migration is idempotent and lets its daily run publish", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const source = "michigantruck";
      const day = new Date().toISOString().slice(0, 10);
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      let calls = 0;

      const runner: ChunkRunner = {
        runChunk: () => {
          calls += 1;

          return Effect.succeed({
            source,
            status: "complete",
            terminal: true,
            cursor: { done: true },
            pagesProcessed: 1,
            raw: 188,
            processed: 188,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: Array.from({ length: 188 }, (_, i) =>
              makeVehicle(source, "westland", i + 1, arrivalIso),
            ),
            yards: [makeYard(source, "westland", "Michigan Truck Parts")],
            observedVins: [],
            errors: [],
          });
        },
      };

      const before = yield* runSourceDailyIngestion({ source, day, runId: "before", runner });
      expect(before.status).toBe("missing_baseline");
      expect(calls).toBe(0);

      const readRows = sql`SELECT source, source_run_id, published_at::float8 AS published_at,
        accepted, yard_counts, sha256 FROM inventory.source_census_baseline WHERE source=${source}`;

      yield* seedMichigantruckCensusBaseline;
      const seeded = yield* readRows;
      expect(seeded).toEqual([
        {
          source,
          source_run_id: "bootstrap-2027-01-02:michigantruck",
          published_at: 1_795_263_452_918,
          accepted: 188,
          yard_counts: [{ code: "westland", accepted: 188 }],
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      ]);

      yield* seedMichigantruckCensusBaseline;
      expect(yield* readRows).toEqual(seeded);

      expect(yield* previousSourceCensus(source)).toMatchObject({
        accepted: 188,
        publishedAt: 1_795_263_452_918,
      });
      expect(yield* previousSourceYardCounts(source)).toEqual([
        { code: "westland", accepted: 188, publishedAt: null },
      ]);

      const after = yield* runSourceDailyIngestion({ source, day, runId: "after", runner });
      expect(after).toMatchObject({ status: "published", accepted: 188, yards: 1 });
      expect(calls).toBe(1);

      const plans = yield* sql`SELECT (plan->>'priorAccepted')::integer AS prior
        FROM inventory.source_census WHERE source=${source}`;

      expect(plans).toEqual([{ prior: 188 }]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("an unverified baseline and an overlapping start cannot dispatch a chunk", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const day = new Date().toISOString().slice(0, 10);

      const runner: ChunkRunner = {
        runChunk: () => Effect.die("A held source must not contact the supplier"),
      };

      const run = { source: "army", day, runId: "missing", runner } as const;
      const missing = yield* runSourceDailyIngestion(run);
      expect(missing.status).toBe("missing_baseline");
      expect(yield* listSourceDays(day)).toEqual([]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO inventory.ingestion_source_day(source, day, attempts, last_started_at, last_run_id)
        VALUES('aero', ${day}::date, 1, ${Date.now()}, 'original')`;

      const duplicate = yield* runSourceDailyIngestion({
        ...run,
        source: "aero",
        runId: "overlap",
      });

      expect(duplicate.status).toBe("not_due");
      const [original] = yield* listSourceDays(day);
      expect(original?.lastRunId).toBe("original");
      expect(original?.attempts).toBe(1);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("a supplier cooldown holds the original attempt without requesting another page", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const day = new Date().toISOString().slice(0, 10);
      let calls = 0;

      const runner: ChunkRunner = {
        runChunk: () => {
          calls += 1;

          return Effect.succeed({
            source: "aero",
            status: "paused",
            terminal: false,
            cursor: { page: 2 },
            pagesProcessed: 0,
            raw: 0,
            processed: 0,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [],
            retryAfterMs: 60_000,
          });
        },
      };

      const run = { source: "aero", day, runId: "cooldown", runner, maxChunks: 2 } as const;
      const first = yield* runSourceDailyIngestion(run);
      expect(calls).toBe(1);
      expect(first.status).toBe("held");
      const [held] = yield* listSourceDays(day);
      expect(held?.lastCompletedAt).toBeNull();
      expect(held?.lastError).toContain("60000");
      expect((yield* runSourceDailyIngestion({ ...run, runId: "again" })).status).toBe("not_due");
      expect(calls).toBe(1);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("Parts Galore updates last_seen_at via heartbeat for observed unchanged vehicles", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const source = "partsgalore";
      const code = "PG-DETROIT";
      const prior = Date.now() - 86_400_000;
      const yard = makeYard(source, code, "Parts Galore");

      const vehicles = Array.from({ length: 500 }, (_, i) =>
        makeVehicle(source, code, i, new Date(prior).toISOString()),
      );

      const [unchanged, updated] = vehicles;

      if (!unchanged || !updated) throw new Error("Missing test vehicles");

      yield* seedSourceCensusBaseline({
        source,
        runId: "detroit-prior",
        publishedAt: prior,
        accepted: vehicles.length,
        sha256: "b".repeat(64),
        yards: [{ code, accepted: vehicles.length }],
      });
      yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [yard],
            vehicles: [unchanged, { ...updated, color: "Blue" }],
            observedVins: [unchanged.vin, updated.vin],
          },
          prior,
          { source, code, keepsOwner: () => false },
        ),
      );
      yield* sql`INSERT INTO inventory.vehicle_observation(vin, observed_at) VALUES (${unchanged.vin}, ${prior + 1_000})`;

      const result = yield* runSourceDailyIngestion({
        source,
        runId: "detroit-today",
        day: new Date().toISOString().slice(0, 10),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source,
              status: "complete",
              terminal: true,
              cursor: { catalog: 1 },
              pagesProcessed: 1,
              raw: vehicles.length,
              processed: vehicles.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles,
              yards: [yard],
              observedVins: [],
              errors: [],
            }),
        },
      });

      expect(result.status).toBe("published");

      const rows =
        yield* sql`SELECT last_seen_at::float8 AS listed, observed_at::float8 AS observed, color
        FROM inventory.vehicle LEFT JOIN inventory.vehicle_observation USING(vin)
        WHERE vin IN (${unchanged.vin}, ${updated.vin}) ORDER BY vin`;

      expect(rows).toEqual([
        { listed: expect.any(Number), observed: null, color: "Silver" },
        { listed: expect.any(Number), observed: null, color: "Silver" },
      ]);
      expect(rows[0]?.listed).toBeGreaterThan(prior + 1_000);
      expect(rows[1]?.listed).toEqual(rows[0]?.listed);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

async function crawlWithUnplacedVin(knownYards: readonly string[]) {
  const source = "utpap";
  const prior = Date.now() - 86_400_000;
  const accepted = makeYard(source, "UT-A", "Utah A");

  const vehicles = Array.from({ length: 2000 }, (_, i) =>
    makeVehicle(source, accepted.code, i, new Date(prior).toISOString()),
  );

  const listed = {
    ...makeVehicle(source, knownYards.at(-1) ?? "", 9000, new Date(prior).toISOString()),
    color: "Red",
  };

  return Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;

      yield* seedSourceCensusBaseline({
        source,
        runId: "utah-prior",
        publishedAt: prior,
        accepted: 1000 * knownYards.length,
        sha256: "b".repeat(64),
        yards: knownYards.map((code) => ({ code, accepted: 1000 })),
      });
      yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [makeYard(source, listed.locationCode, "Utah")],
            vehicles: [listed],
            observedVins: [listed.vin],
          },
          prior,
          { source, code: listed.locationCode, keepsOwner: () => false },
        ),
      );

      const chunk = {
        source,
        pagesProcessed: 1,
        rejected: 0,
        duplicateVehicles: 0,
        errors: [],
      } as const;

      const result = yield* runSourceDailyIngestion({
        source,
        runId: "utah-today",
        day: new Date().toISOString().slice(0, 10),
        runner: {
          // The yard is reported only by the last chunk, after its rows were read.
          runChunk: ({ cursor }) =>
            Effect.succeed(
              cursor === undefined
                ? {
                    ...chunk,
                    status: "paused",
                    terminal: false,
                    cursor: { page: 1 },
                    raw: 1,
                    processed: 1,
                    rejected: 1,
                    vehicles: [],
                    yards: [],
                    observedVins: [{ vin: listed.vin, locationCode: UNPLACED_LOCATION }],
                  }
                : {
                    ...chunk,
                    status: "complete",
                    terminal: true,
                    cursor: { page: 2 },
                    raw: vehicles.length,
                    processed: vehicles.length,
                    vehicles,
                    yards: [accepted],
                    observedVins: [],
                  },
            ),
        },
      });

      const [row] = yield* sql<{ missing: boolean }>`SELECT missing_since_at IS NOT NULL AS missing
        FROM inventory.vehicle WHERE vin=${listed.vin}`;

      return { result, missing: row?.missing };
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}

test("a listed car whose row was unreadable stays when its yard is reported by a later chunk", async () => {
  expect(await crawlWithUnplacedVin(["UT-A"])).toMatchObject({
    result: { status: "published" },
    missing: false,
  });
}, 30_000);

test("an unplaced VIN never blocks a source that preserves a yard", async () => {
  expect(await crawlWithUnplacedVin(["UT-A", "UT-B"])).toMatchObject({
    result: { status: "published" },
    missing: false,
  });
}, 30_000);

test("transient container failures record lastCompletedAt so scheduled retries run", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const day = new Date().toISOString().slice(0, 10);

      const runner = containerChunkRunner(() =>
        Effect.succeed({ status: 503, text: "container busy" }),
      );

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "transient-503",
        runner,
      });

      expect(outcome.status).toBe("held");
      const [row] = yield* listSourceDays(day);
      expect(row?.validationRejected).toBe(false);
      expect(row?.lastCompletedAt).not.toBeNull();
      expect(row?.lastError).toContain("503");
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("reaching the soft pass deadline stops cleanly with lastCompletedAt recorded", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const day = new Date().toISOString().slice(0, 10);
      let calls = 0;

      const runner: ChunkRunner = {
        runChunk: () => {
          calls += 1;

          return Effect.succeed({
            source: "aero",
            status: "paused",
            terminal: false,
            cursor: { page: calls + 1 },
            pagesProcessed: 1,
            raw: 1,
            processed: 1,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [],
          });
        },
      };

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "deadline-stop",
        runner,
        maxChunks: 10,
        deadlineMs: Date.now() - 1,
      });

      expect(calls).toBe(1);
      expect(outcome.status).toBe("held");
      const [row] = yield* listSourceDays(day);
      expect(row?.validationRejected).toBe(false);
      expect(row?.lastCompletedAt).not.toBeNull();
      expect(row?.lastError).toContain("Pass soft deadline reached");
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("soft deadline checkpoints resume across invocations and already_published syncs day status", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowIso = new Date().toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const firstBatch = Array.from({ length: 600 }, (_, i) =>
        makeVehicle("aero", "chicago", i, nowIso),
      );

      const secondBatch = Array.from({ length: 500 }, (_, i) =>
        makeVehicle("aero", "chicago", 600 + i, nowIso),
      );

      const cursors: unknown[] = [];
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const runner: ChunkRunner = {
        runChunk: (req) => {
          cursors.push(req.cursor);

          if (req.cursor === undefined)
            return Effect.succeed({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 2 },
              pagesProcessed: 1,
              raw: firstBatch.length,
              processed: firstBatch.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: firstBatch,
              yards: [yard],
              observedVins: firstBatch.map((v) => ({ vin: v.vin, locationCode: yard.code })),
              errors: [],
            });

          return Effect.succeed({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 3 },
            pagesProcessed: 1,
            raw: secondBatch.length,
            processed: secondBatch.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: secondBatch,
            yards: [yard],
            observedVins: secondBatch.map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          });
        },
      };

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "resume-1",
        runner,
        deadlineMs: Date.now() - 1,
        progressStore,
      });

      expect(first.status).toBe("held");
      const saved = checkpoints.get(`${day}:aero`);
      expect(saved).toBeDefined();
      expect(saved?.cursor).toEqual({ page: 2 });

      // Simulate retry delay elapsing so the second invocation can claim and resume.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 8000000,
            last_completed_at = last_completed_at - 8000000
        WHERE source = 'aero' AND day = ${day}::date`;

      const second = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "resume-2",
        runner,
        progressStore,
      });

      expect(second.status).toBe("published");
      expect(cursors).toEqual([undefined, { page: 2 }]);
      expect(checkpoints.size).toBe(0);

      // Simulate a desynced ingestion_source_day row while source_census already has receipt.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET published = false, last_error = 'interrupted after publish'
        WHERE source = 'aero' AND day = ${day}::date`;

      const third = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "resume-3",
        runner,
        progressStore,
      });

      expect(third.status).toBe("already_published");
      const [row] = yield* listSourceDays(day);
      expect(row?.published).toBe(true);
      expect(row?.lastError).toBeNull();
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("staged census defers publish via pendingPublish checkpoint past soft deadline and publishes without re-crawling", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowIso = new Date().toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", "chicago", i, nowIso),
      );

      let chunkCalls = 0;
      const cursors: import("./handoff-store.ts").TerminalCursorRecord[] = [];

      const onTerminalCursor = (record: (typeof cursors)[number]) =>
        Effect.sync(() => void cursors.push(record));

      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const runner: ChunkRunner = {
        runChunk: () => {
          chunkCalls += 1;

          return Effect.succeed({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 1 },
            pagesProcessed: 1,
            raw: batch.length,
            processed: batch.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch,
            yards: [yard],
            observedVins: batch.map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          });
        },
      };

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "defer-1",
        runner,
        deadlineMs: Date.now() - 1,
        progressStore,
        onTerminalCursor,
      });

      expect(first.status).toBe("held");
      expect(chunkCalls).toBe(1);
      const saved = checkpoints.get(`${day}:aero`);
      expect(saved?.pendingPublish?.runId).toBe("defer-1");
      expect(saved?.vehicles).toEqual([]);
      // The next crawl may continue only from a census that was accepted.
      expect(cursors).toEqual([]);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const second = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "defer-2",
        runner,
        progressStore,
        onTerminalCursor,
      });

      expect(second.status).toBe("published");
      expect(chunkCalls).toBe(1);
      expect(checkpoints.size).toBe(0);
      expect(cursors).toMatchObject([
        { source: "aero", day, runId: "defer-1", terminalCursor: { page: 1 } },
      ]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("a supplier cooldown with progressStore saves the checkpoint and resumes cleanly after cooldown", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      let chunkCalls = 0;

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const nowIso = new Date().toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, nowIso),
      );

      const runner: ChunkRunner = {
        runChunk: (request) => {
          chunkCalls += 1;

          if (chunkCalls === 1) {
            return Effect.succeed({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 2, retryAt: Date.now() + 300_000 },
              pagesProcessed: 1,
              raw: 500,
              processed: 500,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: batch.slice(0, 500),
              yards: [yard],
              observedVins: batch
                .slice(0, 500)
                .map((v) => ({ vin: v.vin, locationCode: yard.code })),
              errors: [],
              retryAfterMs: 300_000,
            });
          }

          expect(request.cursor).toMatchObject({ page: 2 });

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
            vehicles: batch.slice(500),
            yards: [yard],
            observedVins: batch.slice(500).map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          });
        },
      };

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "cool-1",
        runner,
        progressStore,
      });

      expect(first.status).toBe("held");
      expect(chunkCalls).toBe(1);
      const saved = checkpoints.get(`${day}:aero`);
      expect(saved?.vehicles).toHaveLength(500);
      const [held] = yield* listSourceDays(day);
      expect(held?.lastCompletedAt).not.toBeNull();
      expect(held?.lastError).toBe("Pass cooldown saved; checkpoint resumes after 300000 ms.");

      const tooEarly = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "cool-early",
        runner,
        progressStore,
      });

      expect(tooEarly.status).toBe("not_due");
      expect(chunkCalls).toBe(1);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 360000,
            last_completed_at = last_completed_at - 360000
        WHERE source = 'aero' AND day = ${day}::date`;

      const second = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "cool-2",
        runner,
        progressStore,
      });

      expect(second.status).toBe("published");
      expect(chunkCalls).toBe(2);
      expect(checkpoints.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("a transient container 503 preserves the validated R2 checkpoint for resume", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      let chunkCalls = 0;

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const nowIso = new Date().toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, nowIso),
      );

      const runner = containerChunkRunner((body) => {
        chunkCalls += 1;

        if (chunkCalls === 1) {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 2 },
              pagesProcessed: 1,
              raw: 500,
              processed: 500,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: batch.slice(0, 500),
              yards: [yard],
              observedVins: batch
                .slice(0, 500)
                .map((v) => ({ vin: v.vin, locationCode: yard.code })),
              errors: [],
            }),
          });
        }

        if (chunkCalls === 2) {
          return Effect.succeed({
            status: 503,
            text: "Ingestion container request failed: ContainerCrashedError",
          });
        }

        expect(JSON.parse(body)).toMatchObject({ cursor: { page: 2 } });

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 3 },
            pagesProcessed: 1,
            raw: 500,
            processed: 500,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch.slice(500),
            yards: [yard],
            observedVins: batch.slice(500).map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          }),
        });
      });

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "c503-1",
        runner,
        progressStore,
      });

      expect(first.status).toBe("held");
      expect(chunkCalls).toBe(2);
      expect(checkpoints.get(`${day}:aero`)?.vehicles).toHaveLength(500);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const second = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "c503-2",
        runner,
        progressStore,
      });

      expect(second.status).toBe("published");
      expect(chunkCalls).toBe(3);
      expect(checkpoints.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("multi-slice batchContinuation responses drain and publish cleanly even with maxChunks=1", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const day = new Date().toISOString().slice(0, 10);
      const nowIso = new Date().toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, nowIso),
      );

      let calls = 0;

      const runner = containerChunkRunner((rawBody) => {
        calls += 1;

        const parsed: unknown = JSON.parse(rawBody);

        if (calls === 1) {
          expect(parsed).not.toHaveProperty("batchContinuation");

          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 1 },
              pagesProcessed: 0,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: batch.slice(0, 400),
              yards: [],
              observedVins: [],
              errors: [],
              batchContinuation: { id: "batch-1", offset: 400 },
            }),
          });
        }

        if (calls === 2) {
          expect(parsed).toMatchObject({ batchContinuation: { id: "batch-1", offset: 400 } });

          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 1 },
              pagesProcessed: 0,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: batch.slice(400, 800),
              yards: [],
              observedVins: [],
              errors: [],
              batchContinuation: { id: "batch-1", offset: 800 },
            }),
          });
        }

        expect(parsed).toMatchObject({ batchContinuation: { id: "batch-1", offset: 800 } });

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 2 },
            pagesProcessed: 1,
            raw: 1000,
            processed: 1000,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch.slice(800),
            yards: [yard],
            observedVins: batch.map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          }),
        });
      });

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "batch-stream-1",
        runner,
        maxChunks: 1,
        deadlineMs: Date.now() - 1000,
      });

      expect(outcome).toMatchObject({ status: "published", accepted: 1000 });
      expect(calls).toBe(3);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("onProviderStatus reports published on completion, retrying on failure, and skips checkpoint pauses", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;

      const day = new Date().toISOString().slice(0, 10);
      const nowIso = new Date().toISOString();

      const reported: string[] = [];

      // 1. Cooldown checkpoint pause must NOT report retrying.
      const saved = new Map<string, unknown>();

      const pauseOutcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "bs-pause-1",
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 1 },
              retryAfterMs: 300_000,
              pagesProcessed: 1,
              raw: 10,
              processed: 10,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
            }),
          }),
        ),
        progressStore: {
          load: () => Effect.succeed({ status: "missing" } as const),
          save: (cp) =>
            Effect.sync(() => {
              saved.set(cp.source, cp);

              return true;
            }),
          clear: () => Effect.void,
        },
        onProviderStatus: (state) => Effect.sync(() => void reported.push(state)),
      });

      expect(pauseOutcome.status).toBe("held");
      expect(reported).toEqual([]);
      expect(saved.has("aero")).toBe(true);

      // 2. Real failure reports retrying.
      yield* seedSourceCensusBaseline({
        source: "budget",
        runId: "seed-bs-2",
        sha256: "b".repeat(64),
        publishedAt: Date.now() - 86_400_000,
        accepted: 50,
        yards: [{ code: "BUD1", accepted: 50 }],
      });

      const failOutcome = yield* runSourceDailyIngestion({
        source: "budget",
        day,
        runId: "bs-fail-1",
        runner: containerChunkRunner(() =>
          Effect.succeed({ status: 500, text: JSON.stringify({ error: "boom" }) }),
        ),
        onProviderStatus: (state) => Effect.sync(() => void reported.push(`budget:${state}`)),
      });

      expect(failOutcome.status).toBe("held");
      expect(reported).toEqual(["budget:retrying"]);

      // 3. Accepted publication reports published.
      const chazYard = makeYard("chaz", "CHAZ1", "Chaz Yard");

      const vehicles = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("chaz", chazYard.code, i + 1, nowIso),
      );

      yield* seedSourceCensusBaseline({
        source: "chaz",
        runId: "seed-bs-3",
        sha256: "c".repeat(64),
        publishedAt: Date.now() - 86_400_000,
        accepted: 1000,
        yards: [{ code: chazYard.code, accepted: 1000 }],
      });

      const pubOutcome = yield* runSourceDailyIngestion({
        source: "chaz",
        day,
        runId: "bs-pub-1",
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "chaz",
              status: "complete",
              terminal: true,
              cursor: { page: 1 },
              pagesProcessed: 1,
              raw: 1000,
              processed: 1000,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles,
              yards: [chazYard],
              observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: chazYard.code })),
              errors: [],
            }),
          }),
        ),
        onProviderStatus: (state) => Effect.sync(() => void reported.push(`chaz:${state}`)),
      });

      expect(pubOutcome).toMatchObject({ status: "published", accepted: 1000 });
      expect(reported).toEqual(["budget:retrying", "chaz:published"]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("multi-pass checkpoint stops do not consume failed_attempts and allow bounded 2h retries after a failure", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const saved = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(saved, d, s),
        save: (cp) =>
          Effect.sync(() => {
            saved.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            saved.delete(`${d}:${s}`);
          }),
      };

      const yard = makeYard("aero", "chicago", "Chicago Yard");

      // Simulate 4 soft-deadline checkpoint passes -> attempts = 4, failedAttempts = 0.
      for (let pass = 1; pass <= 4; pass += 1) {
        let chunks = 0;

        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: `cp-pass-${pass}`,
          progressStore,
          deadlineMs: Date.now() - 1,
          runner: containerChunkRunner(() => {
            chunks += 1;

            return Effect.succeed({
              status: 200,
              text: JSON.stringify({
                source: "aero",
                status: "paused",
                terminal: false,
                cursor: { page: pass },
                pagesProcessed: 1,
                raw: 1,
                processed: 1,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [makeVehicle("aero", yard.code, pass, new Date().toISOString())],
                yards: [yard],
                observedVins: [],
                errors: [],
              }),
            });
          }),
        });

        expect(outcome.status).toBe("held");
        expect(chunks).toBe(1);

        // Age completion past CHECKPOINT_RESUME_DELAY_MS for the next pass.
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 60000,
            last_completed_at = last_completed_at - 60000
          WHERE source = 'aero' AND day = ${day}::date`;
      }

      const beforeFail = (yield* listSourceDays(day)).find((r) => r.source === "aero");
      expect(beforeFail?.attempts).toBe(4);
      expect(beforeFail?.failedAttempts).toBe(0);

      // Pass 5 hits a transient HTTP 500 -> attempts = 5, failedAttempts = 1.
      const failedPass = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "fail-pass-5",
        progressStore,
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 500,
            text: JSON.stringify({ error: "closing make graph drift" }),
          }),
        ),
      });

      expect(failedPass.status).toBe("held");
      const afterFail1 = (yield* listSourceDays(day)).find((r) => r.source === "aero");
      expect(afterFail1?.attempts).toBe(5);
      expect(afterFail1?.failedAttempts).toBe(1);

      // Age past the 2h retry delay -> pass 6 MUST claim cleanly (previously blocked by attempts >= 3).
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 7200001,
          last_completed_at = last_completed_at - 7200001
        WHERE source = 'aero' AND day = ${day}::date`;

      const retry1 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "fail-pass-6",
        progressStore,
        runner: containerChunkRunner(() =>
          Effect.succeed({ status: 500, text: JSON.stringify({ error: "transient error 2" }) }),
        ),
      });

      expect(retry1.status).toBe("held");
      const afterFail2 = (yield* listSourceDays(day)).find((r) => r.source === "aero");
      expect(afterFail2?.attempts).toBe(6);
      expect(afterFail2?.failedAttempts).toBe(2);

      // Fail a 3rd time -> attempts = 7, failedAttempts = 3, alert fires ONCE, and retries continue after 2h.
      const terminalFailures: TerminalSourceFailure[] = [];

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 7200001,
          last_completed_at = last_completed_at - 7200001
        WHERE source = 'aero' AND day = ${day}::date`;

      const retry2 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "fail-pass-7",
        progressStore,
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
        runner: containerChunkRunner(() =>
          Effect.succeed({ status: 500, text: JSON.stringify({ error: "transient error 3" }) }),
        ),
      });

      expect(retry2.status).toBe("held");
      const afterFail3 = (yield* listSourceDays(day)).find((r) => r.source === "aero");
      expect(afterFail3?.attempts).toBe(7);
      expect(afterFail3?.failedAttempts).toBe(3);
      expect(terminalFailures).toHaveLength(1);
      expect(terminalFailures[0]?.failedAttempts).toBe(3);

      // Fail a 4th time after 2h -> still claims cleanly, failedAttempts = 4, NO duplicate alert.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 7200001,
          last_completed_at = last_completed_at - 7200001
        WHERE source = 'aero' AND day = ${day}::date`;

      const retry4 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "fail-pass-8",
        progressStore,
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
        runner: containerChunkRunner(() =>
          Effect.succeed({ status: 500, text: JSON.stringify({ error: "transient error 4" }) }),
        ),
      });

      expect(retry4.status).toBe("held");
      const afterFail4 = (yield* listSourceDays(day)).find((r) => r.source === "aero");
      expect(afterFail4?.attempts).toBe(8);
      expect(afterFail4?.failedAttempts).toBe(4);
      expect(terminalFailures).toHaveLength(1);

      // 5th try after 2h succeeds and publishes.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 7200001,
          last_completed_at = last_completed_at - 7200001
        WHERE source = 'aero' AND day = ${day}::date`;

      const recoveryIso = new Date().toISOString();

      const recoveryVehicles = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i + 100, recoveryIso),
      );

      const recovered = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "recover-pass-9",
        progressStore,
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "aero",
              status: "complete",
              terminal: true,
              cursor: { page: 1 },
              pagesProcessed: 1,
              raw: recoveryVehicles.length,
              processed: recoveryVehicles.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: recoveryVehicles,
              yards: [yard],
              observedVins: recoveryVehicles.map((v) => ({
                vin: v.vin,
                locationCode: yard.code,
              })),
              errors: [],
            }),
          }),
        ),
      });

      expect(recovered.status).toBe("published");
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("mid-crawl HTTP 403 preserves the validated R2 checkpoint while still bounding failed_attempts and firing retrying status", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      const statuses: string[] = [];
      let chunkCalls = 0;

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const nowIso = new Date().toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, nowIso),
      );

      const runner = containerChunkRunner((body) => {
        chunkCalls += 1;

        if (chunkCalls === 1) {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 2 },
              pagesProcessed: 1,
              raw: 500,
              processed: 500,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: batch.slice(0, 500),
              yards: [yard],
              observedVins: batch
                .slice(0, 500)
                .map((v) => ({ vin: v.vin, locationCode: yard.code })),
              errors: [],
            }),
          });
        }

        if (chunkCalls === 2) {
          return Effect.succeed({
            status: 500,
            text: JSON.stringify({
              error:
                "Scotts https://hondapartsused.com/used-parts/CHEVROLET/CORVETTE: Expected complete unredirected Scotts HTTP200 text/html, received 403. No advanced checkpoint was accepted; prior inventory is preserved.",
            }),
          });
        }

        expect(JSON.parse(body)).toMatchObject({ cursor: { page: 2 } });

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 3 },
            pagesProcessed: 1,
            raw: 500,
            processed: 500,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch.slice(500),
            yards: [yard],
            observedVins: batch.slice(500).map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          }),
        });
      });

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "c403-1",
        runner,
        progressStore,
        onProviderStatus: (state) =>
          Effect.sync(() => {
            statuses.push(state);
          }),
      });

      expect(first.status).toBe("held");
      expect(chunkCalls).toBe(2);
      expect(checkpoints.get(`${day}:aero`)?.vehicles).toHaveLength(500);
      expect(statuses).toEqual(["retrying"]);

      const after403 = (yield* listSourceDays(day)).find((r) => r.source === "aero");
      expect(after403?.failedAttempts).toBe(1);
      expect(after403?.lastError).toContain("received 403");

      // 403 refusal waits longer than 2h: still not_due at 2h, resumes cleanly after 4h refusal delay.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${RETRY_DELAY_MS + 1},
            last_completed_at = last_completed_at - ${RETRY_DELAY_MS + 1}
        WHERE source = 'aero' AND day = ${day}::date`;

      const tooEarly = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "c403-too-early",
        runner,
        progressStore,
      });

      expect(tooEarly.status).toBe("not_due");

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${REFUSAL_RETRY_BASE_DELAY_MS - RETRY_DELAY_MS},
            last_completed_at = last_completed_at - ${REFUSAL_RETRY_BASE_DELAY_MS - RETRY_DELAY_MS}
        WHERE source = 'aero' AND day = ${day}::date`;

      const second = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "c403-2",
        runner,
        progressStore,
        onProviderStatus: (state) =>
          Effect.sync(() => {
            statuses.push(state);
          }),
      });

      expect(second.status).toBe("published");
      expect(chunkCalls).toBe(3);
      expect(checkpoints.size).toBe(0);
      expect(statuses).toEqual(["retrying", "published"]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("root HTTP 403 before any validated cursor does not save a checkpoint", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const day = new Date().toISOString().slice(0, 10);
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "root-403",
        progressStore,
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 500,
            text: JSON.stringify({ error: "Expected HTTP 200, received HTTP 403." }),
          }),
        ),
      });

      expect(outcome.status).toBe("held");
      expect(checkpoints.size).toBe(0);
      const row = (yield* listSourceDays(day)).find((r) => r.source === "aero");
      expect(row?.failedAttempts).toBe(1);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("consecutive zero-progress cooldowns preserve checkpoints up to 4 passes then clear and increment failed_attempts", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const saved = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(saved, d, s),
        save: (cp) =>
          Effect.sync(() => {
            saved.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            saved.delete(`${d}:${s}`);
          }),
      };

      const yard = makeYard("aero", "chicago", "Chicago Yard");

      // Pass 1 advances 1 page and hits a cooldown (consecutiveCooldowns stays 0).
      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "cd-1",
        progressStore,
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 1 },
              retryAfterMs: 600_000,
              pagesProcessed: 1,
              raw: 1,
              processed: 1,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [makeVehicle("aero", yard.code, 1, new Date().toISOString())],
              yards: [yard],
              observedVins: [],
              errors: [],
            }),
          }),
        ),
      });

      expect(first.status).toBe("held");
      expect(saved.get(`${day}:aero`)?.consecutiveCooldowns).toBeUndefined();

      // Passes 2-5 return zero-progress cooldowns -> checkpoint stays preserved with counter 1..4.
      for (let i = 1; i <= 4; i += 1) {
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 700000,
            last_completed_at = last_completed_at - 700000
          WHERE source = 'aero' AND day = ${day}::date`;

        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: `cd-zero-${i}`,
          progressStore,
          runner: containerChunkRunner(() =>
            Effect.succeed({
              status: 200,
              text: JSON.stringify({
                source: "aero",
                status: "paused",
                terminal: false,
                cursor: { page: 1 },
                retryAfterMs: 600_000,
                pagesProcessed: 0,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              }),
            }),
          ),
        });

        expect(outcome.status).toBe("held");
        expect(saved.get(`${day}:aero`)?.consecutiveCooldowns).toBe(i);
        const row = (yield* listSourceDays(day)).find((r) => r.source === "aero");
        expect(row?.failedAttempts).toBe(0);
      }

      // Pass 6 (5th consecutive zero-progress cooldown) clears stale checkpoint and increments failed_attempts.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 700000,
          last_completed_at = last_completed_at - 700000
        WHERE source = 'aero' AND day = ${day}::date`;

      const exhausted = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "cd-zero-5",
        progressStore,
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 1 },
              retryAfterMs: 600_000,
              pagesProcessed: 0,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
            }),
          }),
        ),
      });

      expect(exhausted.status).toBe("held");
      expect(saved.has(`${day}:aero`)).toBe(false);
      const afterExhausted = (yield* listSourceDays(day)).find((r) => r.source === "aero");
      expect(afterExhausted?.failedAttempts).toBe(1);
      expect(afterExhausted?.lastError).toContain("stayed in cooldown for 5 consecutive passes");
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("chunk-1 NoContainerInstanceError 503 defers 60s without burning failed_attempts or firing exhaustion alerts, then publishes on recovery", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, nowIso),
      );

      // Seed 2 prior real failures (just like oem/rtp before a container rollout deploy).
      yield* sql`INSERT INTO inventory.ingestion_source_day(
          source, day, attempts, failed_attempts, published, validation_rejected,
          last_started_at, last_completed_at, last_run_id, last_error
        )
        VALUES(
          'aero', ${day}::date, 2, 2, false, false,
          ${nowMs - 8_000_000}, ${nowMs - 7_500_000}, 'prior-fail-2', 'Upstream HTTP 502'
        )`;

      let calls = 0;
      const statuses: string[] = [];
      const terminalFailures: TerminalSourceFailure[] = [];

      const runner = containerChunkRunner(() => {
        calls += 1;

        if (calls === 1) {
          return Effect.succeed({
            status: 503,
            text: "Ingestion container request failed: NoContainerInstanceError: No container instance available (cause: Error: There is no container instance that can be provided to this Durable Object, try again later)",
          });
        }

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 1 },
            pagesProcessed: 1,
            raw: batch.length,
            processed: batch.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch,
            yards: [yard],
            observedVins: batch.map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          }),
        });
      });

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "rollout-503-1",
        runner,
        onProviderStatus: (state) =>
          Effect.sync(() => {
            statuses.push(state);
          }),
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
      });

      expect(first.status).toBe("held");
      expect(calls).toBe(1);
      expect(statuses).toEqual([]);
      expect(terminalFailures).toEqual([]);

      const [deferred] = yield* listSourceDays(day);
      expect(deferred?.attempts).toBe(3);
      expect(deferred?.failedAttempts).toBe(2);
      expect(deferred?.lastCompletedAt).not.toBeNull();
      expect(deferred?.lastError).toBe(formatContainerUnavailableCooldownError(1));

      // Before the 60s cooldown elapses, the source cannot claim again.
      const tooEarly = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "rollout-503-early",
        runner,
      });

      expect(tooEarly.status).toBe("not_due");
      expect(calls).toBe(1);

      // After 60s elapse, the source claims and publishes cleanly.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${CONTAINER_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${CONTAINER_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'aero' AND day = ${day}::date`;

      const recovered = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "rollout-503-2",
        runner,
        onProviderStatus: (state) =>
          Effect.sync(() => {
            statuses.push(state);
          }),
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
      });

      expect(recovered.status).toBe("published");
      expect(calls).toBe(2);
      expect(statuses).toEqual(["published"]);
      expect(terminalFailures).toEqual([]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("chunk-1 stale-container Unknown ingestion source 400 defers during rollout without rejecting, then fails closed past cap", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, nowIso),
      );

      let calls = 0;
      const terminalFailures: TerminalSourceFailure[] = [];

      const recoveringRunner = containerChunkRunner(() => {
        calls += 1;

        if (calls === 1) {
          return Effect.succeed({
            status: 400,
            text: JSON.stringify({ error: "Unknown ingestion source." }),
          });
        }

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 1 },
            pagesProcessed: 1,
            raw: batch.length,
            processed: batch.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch,
            yards: [yard],
            observedVins: batch.map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          }),
        });
      });

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "rollout-400-1",
        runner: recoveringRunner,
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
      });

      expect(first.status).toBe("held");
      expect(calls).toBe(1);
      expect(terminalFailures).toEqual([]);

      const [deferred] = yield* listSourceDays(day);
      expect(deferred?.attempts).toBe(1);
      expect(deferred?.failedAttempts).toBe(0);
      expect(deferred?.validationRejected).toBe(false);
      expect(deferred?.lastError).toBe(formatContainerUnavailableCooldownError(1));

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${CONTAINER_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${CONTAINER_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'aero' AND day = ${day}::date`;

      const recovered = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "rollout-400-2",
        runner: recoveringRunner,
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
      });

      expect(recovered.status).toBe("published");
      expect(calls).toBe(2);
      expect(terminalFailures).toEqual([]);

      // When a misconfigured source hits the deferral cap, it still fails closed as validation_rejected.
      yield* seedSourceCensusBaseline({
        source: "army",
        runId: "previous-army",
        publishedAt: nowMs - 86_400_000,
        accepted: 500,
        sha256: "b".repeat(64),
        yards: [{ code: "chicago", accepted: 500 }],
      });
      yield* sql`INSERT INTO inventory.ingestion_source_day(
          source, day, attempts, failed_attempts, published, validation_rejected,
          last_started_at, last_completed_at, last_run_id, last_error
        )
        VALUES(
          'army', ${day}::date, 6, 0, false, false,
          ${nowMs - CONTAINER_UNAVAILABLE_COOLDOWN_MS - 10_000},
          ${nowMs - CONTAINER_UNAVAILABLE_COOLDOWN_MS - 5_000},
          'rollout-400-cap',
          ${formatContainerUnavailableCooldownError(MAX_CONTAINER_UNAVAILABLE_DEFERRALS)}
        )`;

      const alwaysUnknownRunner = containerChunkRunner(() =>
        Effect.succeed({
          status: 400,
          text: JSON.stringify({ error: "Unknown ingestion source." }),
        }),
      );

      const rejected = yield* runSourceDailyIngestion({
        source: "army",
        day,
        runId: "rollout-400-7",
        runner: alwaysUnknownRunner,
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
      });

      expect(rejected.status).toBe("rejected");
      expect(terminalFailures).toHaveLength(1);
      expect(terminalFailures[0]?.status).toBe("rejected");

      const armyRow = (yield* listSourceDays(day)).find((entry) => entry.source === "army");
      expect(armyRow?.validationRejected).toBe(true);
      expect(armyRow?.lastError).toContain("Unknown ingestion source.");
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("repeated chunk-1 NoContainerInstanceError 503s never burn failed_attempts or fire external failure alerts and still respect daily attempt ceiling", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();
      const statuses: string[] = [];
      const terminalFailures: TerminalSourceFailure[] = [];

      const brokenRunner = containerChunkRunner(() =>
        Effect.succeed({
          status: 503,
          text: "Ingestion container request failed: NoContainerInstanceError: No container instance available (cause: Error: There is no container instance that can be provided to this Durable Object, try again later)",
        }),
      );

      // Seed 2 prior external failures: our own container 503 MUST NOT bump failed_attempts to 3 or alert.
      yield* sql`INSERT INTO inventory.ingestion_source_day(
          source, day, attempts, failed_attempts, published, validation_rejected,
          last_started_at, last_completed_at, last_run_id, last_error
        )
        VALUES(
          'aero', ${day}::date, 2, 2, false, false,
          ${nowMs - 8_000_000}, ${nowMs - 7_500_000}, 'prior-fail-2', 'Upstream HTTP 502'
        )`;

      for (let deferral = 1; deferral <= MAX_CONTAINER_UNAVAILABLE_DEFERRALS; deferral += 1) {
        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: `cap-defer-${deferral}`,
          runner: brokenRunner,
          onProviderStatus: (state) =>
            Effect.sync(() => {
              statuses.push(state);
            }),
          onTerminalFailure: (failure) =>
            Effect.sync(() => {
              terminalFailures.push(failure);
            }),
        });

        expect(outcome.status).toBe("held");
        const [row] = yield* listSourceDays(day);
        expect(row?.failedAttempts).toBe(2);
        expect(row?.lastError).toBe(formatContainerUnavailableCooldownError(deferral));
        expect(statuses).toEqual([]);
        expect(terminalFailures).toEqual([]);

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - ${CONTAINER_UNAVAILABLE_COOLDOWN_MS + 1000},
              last_completed_at = last_completed_at - ${CONTAINER_UNAVAILABLE_COOLDOWN_MS + 1000}
          WHERE source = 'aero' AND day = ${day}::date`;
      }

      // Past the 60s deferral window, NoContainerInstanceError records the real error
      // but STILL classifies as our internal runner error: failedAttempts stays 2,
      // no external alert fires, and it retries within minutes (INTERNAL_RETRY_DELAY_MS).
      const postDeferral = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "cap-post-deferral",
        runner: brokenRunner,
        onProviderStatus: (state) =>
          Effect.sync(() => {
            statuses.push(state);
          }),
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
      });

      expect(postDeferral.status).toBe("held");
      const [row] = yield* listSourceDays(day);
      expect(row?.failedAttempts).toBe(2);
      expect(row?.lastError).toContain("NoContainerInstanceError");
      expect(statuses).toEqual([]);
      expect(terminalFailures).toEqual([]);
      expect(
        dueSources({
          days: row ? [row] : [],
          enabledSources: ["aero"],
          pausedSources: new Set(),
          nowMs: (row?.lastCompletedAt ?? nowMs) + INTERNAL_RETRY_DELAY_MS,
        }),
      ).toEqual(["aero"]);

      // Also verify hitting MAX_CHECKPOINT_ATTEMPTS_PER_DAY still caps total daily attempts
      // AND fires the ceiling alert once so no source ever stops silently for the day.
      yield* seedSourceCensusBaseline({
        source: "budget",
        runId: "previous-budget",
        publishedAt: nowMs - 86_400_000,
        accepted: 50,
        sha256: "d".repeat(64),
        yards: [{ code: "BUD1", accepted: 50 }],
      });

      yield* sql`INSERT INTO inventory.ingestion_source_day(
          source, day, attempts, failed_attempts, published, validation_rejected,
          last_started_at, last_completed_at, last_run_id, last_error
        )
        VALUES(
          'budget', ${day}::date, ${MAX_CHECKPOINT_ATTEMPTS_PER_DAY - 1}, 0, false, false,
          ${nowMs - 8_000_000}, ${nowMs - 7_500_000}, 'budget-95', 'Upstream HTTP 502'
        )`;

      const capFailures: TerminalSourceFailure[] = [];

      const dailyCapOutcome = yield* runSourceDailyIngestion({
        source: "budget",
        day,
        runId: "budget-96",
        runner: brokenRunner,
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            capFailures.push(failure);
          }),
      });

      expect(dailyCapOutcome.status).toBe("held");
      const budgetRow = (yield* listSourceDays(day)).find((r) => r.source === "budget");
      expect(budgetRow?.attempts).toBe(MAX_CHECKPOINT_ATTEMPTS_PER_DAY);
      expect(budgetRow?.failedAttempts).toBe(0);
      expect(budgetRow?.lastError).toContain("NoContainerInstanceError");
      expect(capFailures).toHaveLength(1);
      expect(capFailures[0]?.source).toBe("budget");
      expect(
        dueSources({
          days: budgetRow ? [budgetRow] : [],
          enabledSources: ["budget"],
          pausedSources: new Set(),
          nowMs: Date.now() + 24 * 60 * 60_000,
        }),
      ).toEqual([]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("passes loadPreviousCursor only on chunk 1 and omits it once cursor advances", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();

      yield* seedSourceCensusBaseline({
        source: "six03",
        runId: "previous-six03",
        publishedAt: nowMs - 86_400_000,
        accepted: 500,
        sha256: "e".repeat(64),
        yards: [{ code: "plaistow", accepted: 500 }],
      });

      const previousTerminal = { source: "six03", version: 1, phase: "complete" };
      const seenRequests: Array<{ cursor: unknown; previousCursor: unknown }> = [];
      let loads = 0;

      const runner: ChunkRunner = {
        runChunk: (request) =>
          Effect.sync(() => {
            seenRequests.push({
              cursor: request.cursor,
              previousCursor: request.previousCursor,
            });

            if (seenRequests.length === 1) {
              return {
                source: "six03",
                status: "paused" as const,
                terminal: false,
                cursor: { source: "six03", phase: "details", step: 1 },
                pagesProcessed: 8,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              };
            }

            return {
              source: "six03",
              status: "complete" as const,
              terminal: true,
              cursor: { source: "six03", version: 1, phase: "complete" },
              pagesProcessed: 1,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
            };
          }),
      };

      const outcome = yield* runSourceDailyIngestion({
        source: "six03",
        day,
        runId: "six03-warm-1",
        runner,
        loadPreviousCursor: () =>
          Effect.sync(() => {
            loads += 1;

            return previousTerminal;
          }),
      });

      expect(outcome.status).toBe("rejected"); // zero yards in synthetic stub, after 2 chunks
      expect(loads).toBe(1);
      expect(seenRequests).toEqual([
        { cursor: undefined, previousCursor: previousTerminal },
        { cursor: { source: "six03", phase: "details", step: 1 }, previousCursor: undefined },
      ]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("denton mid-crawl HTTP 403 cooldown deferral preserves checkpoint without burning failed_attempts while chunk-1 403 exhausts boundedly", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();

      yield* seedSourceCensusBaseline({
        source: "denton",
        runId: "previous-denton",
        publishedAt: nowMs - 86_400_000,
        accepted: 1_000,
        sha256: "f".repeat(64),
        yards: [{ code: "KS12", accepted: 1_000 }],
      });

      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const nowIso = new Date().toISOString();
      const yard = makeYard("denton", "KS12", "Denton Auto Parts");

      const batch = Array.from({ length: 1_000 }, (_, i) =>
        makeVehicle("denton", yard.code, i, nowIso),
      );

      let chunkCalls = 0;

      const runner = containerChunkRunner((body) => {
        chunkCalls += 1;

        // Chunk 1 advances and returns paused cursor.
        if (chunkCalls === 1) {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "denton",
              status: "paused",
              terminal: false,
              cursor: { source: "denton", phase: "active", requests: 8 },
              pagesProcessed: 8,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
            }),
          });
        }

        // Chunk 2 hits mid-crawl /used-parts/MITSUBISHI/DIAMANTE/ 403 deferral (HTTP 200 paused + 10m cooldown).
        if (chunkCalls === 2) {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              source: "denton",
              status: "paused",
              terminal: false,
              cursor: { source: "denton", phase: "active", requests: 8 },
              pagesProcessed: 0,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [
                "Denton https://dentonauto.com/used-parts/MITSUBISHI/DIAMANTE/ is not ready to be read: HTTP 403 mid-crawl rate limit or temporary refusal (server=cloudflare).",
              ],
              retryAfterMs: 600_000,
            }),
          });
        }

        // Resumed chunk after cooldown completes from the preserved checkpoint.
        expect(JSON.parse(body)).toMatchObject({
          cursor: { source: "denton", phase: "active", requests: 8 },
        });

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            source: "denton",
            status: "complete",
            terminal: true,
            cursor: { source: "denton", phase: "complete" },
            pagesProcessed: 5,
            raw: 1_000,
            processed: 1_000,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch,
            yards: [yard],
            observedVins: batch.map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          }),
        });
      });

      const first = yield* runSourceDailyIngestion({
        source: "denton",
        day,
        runId: "denton-mid403-1",
        runner,
        progressStore,
      });

      expect(first.status).toBe("held");
      expect(chunkCalls).toBe(2);
      expect(checkpoints.get(`${day}:denton`)?.cursor).toEqual({
        source: "denton",
        phase: "active",
        requests: 8,
      });

      const afterDeferral = (yield* listSourceDays(day)).find((r) => r.source === "denton");
      expect(afterDeferral?.failedAttempts).toBe(0);
      expect(afterDeferral?.lastError).toBe(
        "Pass cooldown saved; checkpoint resumes after 600000 ms.",
      );

      // After the 10-minute cooldown elapses, the crawl resumes and publishes cleanly.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 600001,
            last_completed_at = last_completed_at - 600001
        WHERE source = 'denton' AND day = ${day}::date`;

      const resumed = yield* runSourceDailyIngestion({
        source: "denton",
        day,
        runId: "denton-mid403-2",
        runner,
        progressStore,
      });

      expect(resumed.status).toBe("published");
      expect(chunkCalls).toBe(3);
      expect(checkpoints.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );

  // Separate clean run: denton chunk-1 HTTP 500 403 (cold start, no checkpoint)
  // burns failed_attempts and reaches terminal exhaustion at MAX_ATTEMPTS_PER_DAY.
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();

      yield* seedSourceCensusBaseline({
        source: "denton",
        runId: "previous-denton-cold",
        publishedAt: nowMs - 86_400_000,
        accepted: 1_000,
        sha256: "a".repeat(64),
        yards: [{ code: "KS12", accepted: 1_000 }],
      });

      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const terminalFailures: Array<{ failedAttempts: number }> = [];

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (attempt > 1) {
          const requiredDelay = refusalRetryDelayMs(attempt - 1);
          yield* sql`UPDATE inventory.ingestion_source_day
            SET last_started_at = last_started_at - ${requiredDelay + 1},
                last_completed_at = last_completed_at - ${requiredDelay + 1}
            WHERE source = 'denton' AND day = ${day}::date`;
        }

        const cold = yield* runSourceDailyIngestion({
          source: "denton",
          day,
          runId: `denton-cold403-${attempt}`,
          progressStore,
          runner: containerChunkRunner(() =>
            Effect.succeed({
              status: 500,
              text: JSON.stringify({
                error:
                  "Denton request/body https://dentonauto.com/about-us/: Expected owned complete HTTP 200 HTML or exact native slash HTTP 301; received HTTP 403",
              }),
            }),
          ),
          onTerminalFailure: (failure) =>
            Effect.sync(() => {
              terminalFailures.push({ failedAttempts: failure.failedAttempts });
            }),
        });

        expect(cold.status).toBe("held");
      }

      const dentonRow = (yield* listSourceDays(day)).find((r) => r.source === "denton");
      expect(dentonRow?.failedAttempts).toBe(3);
      expect(checkpoints.has(`${day}:denton`)).toBe(false);
      expect(terminalFailures).toEqual([{ failedAttempts: 3 }]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("an unexpected defect after recordAttemptStart closes last_completed_at instead of orphaning the source", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;

      const day = new Date().toISOString().slice(0, 10);

      yield* seedSourceCensusBaseline({
        source: "scotts",
        runId: "previous-scotts",
        publishedAt: Date.now() - 86_400_000,
        accepted: 100,
        sha256: "e".repeat(64),
        yards: [{ code: "yard-1", accepted: 100 }],
      });

      const exit = yield* Effect.exit(
        runSourceDailyIngestion({
          source: "scotts",
          day,
          runId: "scotts-defect-1",
          runner: containerChunkRunner(() =>
            Effect.die(new Error("Simulated R2/DO transport crash")),
          ),
          progressStore: {
            load: () => Effect.die(new Error("Simulated R2 checkpoint load defect")),
            save: () => Effect.succeed(true),
            clear: () => Effect.void,
          },
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);

      const scottsRow = (yield* listSourceDays(day)).find((r) => r.source === "scotts");
      expect(scottsRow?.attempts).toBe(1);
      expect(scottsRow?.failedAttempts).toBe(0);
      expect(scottsRow?.lastCompletedAt).not.toBeNull();
      expect(scottsRow?.lastError).toContain("Simulated R2 checkpoint load defect");
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

/** A two-page census whose first page is read on one UTC day and whose second
 * is read on the next. */
function twoDayCensus(yesterday: string) {
  const yard = makeYard("aero", "chicago", "Aero Auto Parts");
  const readAt = `${yesterday}T22:00:00.000Z`;

  const vehicles = Array.from({ length: 1100 }, (_, i) =>
    makeVehicle("aero", "chicago", i, readAt),
  );

  const observed = (part: typeof vehicles) =>
    part.map((v) => ({ vin: v.vin, locationCode: yard.code }));

  const first = vehicles.slice(0, 600);
  const second = vehicles.slice(600);
  const cursors: unknown[] = [];
  const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

  const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
    load: (d, s) => readMapCheckpoint(checkpoints, d, s),
    save: (cp) =>
      Effect.sync(() => {
        checkpoints.set(`${cp.day}:${cp.source}`, cp);

        return true;
      }),
    clear: (d, s) => Effect.sync(() => void checkpoints.delete(`${d}:${s}`)),
  };

  const runner: ChunkRunner = {
    runChunk: (req) => {
      cursors.push(req.cursor);
      const opening = req.cursor === undefined;
      const part = opening ? first : second;

      return Effect.succeed({
        source: "aero",
        status: opening ? "paused" : "complete",
        terminal: !opening,
        cursor: { page: opening ? 2 : 3 },
        pagesProcessed: 1,
        raw: part.length,
        processed: part.length,
        rejected: 0,
        duplicateVehicles: 0,
        vehicles: part,
        yards: [yard],
        observedVins: observed(part),
        errors: [],
      });
    },
  };

  return {
    cursors,
    checkpoints,
    progressStore,
    runner,
    unfinished: {
      version: 1 as const,
      source: "aero" as const,
      day: yesterday,
      cursor: { page: 2 },
      pagesProcessed: 1,
      raw: first.length,
      processed: first.length,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [yard],
      vehicles: first,
      observed: observed(first),
    },
  };
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

test("a multi-day source continues yesterday's unfinished census and publishes all of it", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const yesterday = utcDay(Date.now() - 86_400_000);
      const census = twoDayCensus(yesterday);
      census.checkpoints.set(`${yesterday}:aero`, census.unfinished);

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day: utcDay(Date.now()),
        runId: "multi-day",
        runner: census.runner,
        progressStore: census.progressStore,
        resumeDays: 2,
      });

      expect(census.cursors).toEqual([{ page: 2 }]);
      expect(outcome).toMatchObject({ status: "published", observed: 1100 });
      expect(census.checkpoints.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("a one-day source starts over instead of continuing yesterday's census", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const yesterday = utcDay(Date.now() - 86_400_000);
      const census = twoDayCensus(yesterday);
      census.checkpoints.set(`${yesterday}:aero`, census.unfinished);

      yield* runSourceDailyIngestion({
        source: "aero",
        day: utcDay(Date.now()),
        runId: "one-day",
        runner: census.runner,
        progressStore: census.progressStore,
      });

      expect(census.cursors[0]).toBeUndefined();
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("earlier progress stays when it cannot be moved to the new day", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const yesterday = utcDay(Date.now() - 86_400_000);
      const census = twoDayCensus(yesterday);
      census.checkpoints.set(`${yesterday}:aero`, census.unfinished);

      yield* runSourceDailyIngestion({
        source: "aero",
        day: utcDay(Date.now()),
        runId: "lost-write",
        runner: census.runner,
        progressStore: { ...census.progressStore, save: () => Effect.succeed(false) },
        resumeDays: 2,
      });

      expect(census.checkpoints.has(`${yesterday}:aero`)).toBe(true);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("a multi-day source keeps its progress when midnight passes during a run", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const started = Date.now();
      const day = utcDay(started);
      const census = twoDayCensus(utcDay(started - 86_400_000));
      const clock = spyOn(Date, "now");

      try {
        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: "midnight",
          runner: {
            runChunk: (req) => {
              clock.mockReturnValue(started + 86_400_000);

              return census.runner.runChunk(req);
            },
          },
          progressStore: census.progressStore,
          resumeDays: 2,
        });

        expect(outcome.status).toBe("held");
      } finally {
        clock.mockRestore();
      }

      expect(census.cursors).toEqual([undefined]);
      expect(census.checkpoints.get(`${day}:aero`)?.cursor).toEqual({ page: 2 });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

/** Publishes URG yards with the given car counts, as one run started at `now`. */
const publishUrg = Effect.fnUntraced(function* (now: number, counts: Record<string, number>) {
  const readAt = new Date(now - 3_600_000).toISOString();

  const vehicles = Object.entries(counts).flatMap(([code, count]) =>
    Array.from({ length: count }, (_, i) =>
      makeVehicle("urgiis", code, (code === "chucks" ? 10_000 : 0) + i, readAt),
    ),
  );

  const clock = spyOn(Date, "now").mockReturnValue(now);

  try {
    return yield* runSourceDailyIngestion({
      source: "urgiis",
      day: utcDay(now),
      runId: `urg-${now}`,
      runner: {
        runChunk: () =>
          Effect.succeed({
            source: "urgiis",
            status: "complete",
            terminal: true,
            cursor: { done: true },
            pagesProcessed: 1,
            raw: vehicles.length,
            processed: vehicles.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles,
            yards: Object.keys(counts).map((code) => makeYard("urgiis", code, code)),
            observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
            errors: [],
          }),
      },
    });
  } finally {
    clock.mockRestore();
  }
});

const liveUrgCounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{ code: string; n: number }>`SELECT location_code AS code,
    count(*)::integer AS n FROM inventory.vehicle
    WHERE source='urgiis' AND missing_since_at IS NULL GROUP BY 1`;

  return Object.fromEntries(rows.map((row) => [row.code, row.n]));
});

const seedUrg = seedSourceCensusBaseline({
  source: "urgiis",
  runId: "previous-urgiis",
  publishedAt: NOW_MS - 10 * 86_400_000,
  accepted: 2_000,
  sha256: "b".repeat(64),
  yards: [
    { code: "higgins", accepted: 1_100 },
    { code: "chucks", accepted: 900 },
  ],
});

const backdateUrgCommittedAt = (committedAtMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE inventory.source_census
      SET receipt = jsonb_set(receipt, '{committedAt}', to_jsonb(${committedAtMs}::bigint))
      WHERE source = 'urgiis' AND receipt IS NOT NULL`;
  });

test("a URG yard publishes while a blocked yard keeps its cars", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      yield* seedUrg;
      const yesterday = yield* publishUrg(Date.now() - 86_400_000, { higgins: 1_100, chucks: 900 });
      expect(yesterday.status).toBe("published");

      const today = yield* publishUrg(Date.now(), { higgins: 900 });
      expect(today).toMatchObject({ status: "published", accepted: 900 });
      expect((yield* liveUrgCounts)["chucks"]).toBe(900);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

test("a URG yard that lost over half its cars is refused even when the others are healthy", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      yield* seedUrg;
      const nineDaysAgo = Date.now() - 9 * 86_400_000;
      yield* publishUrg(nineDaysAgo, { higgins: 1_100, chucks: 900 });
      yield* backdateUrgCommittedAt(nineDaysAgo);

      // 540 cars meet the yard's floor of 492 and the 9-day 60% drop guard cap, but not half of 1,100.
      const today = yield* publishUrg(Date.now(), { higgins: 540, chucks: 900 });
      expect(today).toMatchObject({ status: "rejected" });
      expect("error" in today ? today.error : "").toContain("URG yard higgins");
      expect(yield* liveUrgCounts).toEqual({ higgins: 1_100, chucks: 900 });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

test("persists per-yard blocked reasons and rejection errors before clearing progress on SourceCensusConflict (inline and deferred pendingPublish)", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      yield* seedUrg;
      const nineDaysAgo = Date.now() - 9 * 86_400_000;
      yield* publishUrg(nineDaysAgo, { higgins: 1_100, chucks: 900 });
      yield* backdateUrgCommittedAt(nineDaysAgo);

      const now = Date.now();
      const day = utcDay(now);
      const readAt = new Date(now - 3_600_000).toISOString();

      // 540 cars for higgins triggers SourceCensusConflict (< half of 1,100) while chucks & norbs are blocked.
      const vehicles = Array.from({ length: 540 }, (_, i) =>
        makeVehicle("urgiis", "higgins", i, readAt),
      );

      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      const events: string[] = [];
      const recordedDiagnostics: import("./run-diagnostics.ts").RunDiagnostics[] = [];

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            events.push("save");
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            events.push("clear");
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const clock = spyOn(Date, "now").mockReturnValue(now);

      try {
        // Trigger deferred pendingPublish (same path as >=20k vehicle runs like production urgiis)
        // by setting deadlineMs = now so Pass 1 stages and saves pendingPublish + diagnostics.
        const pass1 = yield* runSourceDailyIngestion({
          source: "urgiis",
          day,
          runId: "urg-conflict-pass1",
          deadlineMs: now,
          progressStore,
          runner: {
            runChunk: () =>
              Effect.succeed({
                source: "urgiis",
                status: "complete",
                terminal: true,
                cursor: {
                  source: "urgiis",
                  phase: "complete",
                  completed: [
                    { code: "higgins", accepted: 540 },
                    { code: "chucks", blocked: "Chucks owner page returned HTTP 403" },
                    { code: "norbs", blocked: "Norbs model page failed 3 attempts" },
                  ],
                },
                pagesProcessed: 2,
                raw: vehicles.length,
                processed: vehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles,
                yards: [makeYard("urgiis", "higgins", "Higgins")],
                observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
                errors: [],
                warnings: ["Norbs failed model page 3 times before blocking"],
              }),
          },
          onDiagnostics: (diag) =>
            Effect.sync(() => {
              events.push("diagnostics");
              recordedDiagnostics.push(diag);
            }),
        });

        expect(pass1.status).toBe("held");
        expect(checkpoints.get(`${day}:urgiis`)?.pendingPublish).toBeDefined();
        expect(checkpoints.get(`${day}:urgiis`)?.diagnostics?.yardIssues).toEqual([
          {
            code: "chucks",
            disposition: "blocked",
            reason: "Chucks owner page returned HTTP 403",
          },
          {
            code: "norbs",
            disposition: "blocked",
            reason: "Norbs model page failed 3 attempts",
          },
        ]);

        // Advance past checkpoint resume delay for Pass 2.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 60000,
              last_completed_at = last_completed_at - 60000
          WHERE source = 'urgiis' AND day = ${day}::date`;

        const pass2 = yield* runSourceDailyIngestion({
          source: "urgiis",
          day,
          runId: "urg-conflict-pass2",
          progressStore,
          runner: {
            runChunk: () =>
              Effect.die(new Error("Chunk runner must not run during pendingPublish")),
          },
          onDiagnostics: (diag) =>
            Effect.sync(() => {
              events.push("diagnostics");
              recordedDiagnostics.push(diag);
            }),
        });

        expect(pass2.status).toBe("rejected");
        expect(checkpoints.has(`${day}:urgiis`)).toBe(false);
        expect(events).toEqual(["save", "diagnostics", "clear"]);
        expect(recordedDiagnostics).toHaveLength(1);
        expect(recordedDiagnostics[0]).toMatchObject({
          source: "urgiis",
          day,
          runId: "urg-conflict-pass2",
          outcome: "rejected",
          acceptedYards: ["higgins"],
          preservedYards: ["chucks"],
          yardIssues: [
            {
              code: "chucks",
              disposition: "blocked",
              reason: "Chucks owner page returned HTTP 403",
            },
            {
              code: "norbs",
              disposition: "blocked",
              reason: "Norbs model page failed 3 attempts",
            },
          ],
          warnings: ["Norbs failed model page 3 times before blocking"],
        });
        expect(recordedDiagnostics[0]?.error).toContain("SourceCensusConflict:");
        expect(recordedDiagnostics[0]?.error).toContain(
          "below its absolute or previous accepted count floor",
        );
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

test("persists blocked/preserved yard reasons on partial-yard accepted publish and ignores diagnostic write failures", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      yield* seedUrg;
      const yesterday = Date.now() - 86_400_000;
      yield* publishUrg(yesterday, { higgins: 1_100, chucks: 900 });

      const now = Date.now();
      const day = utcDay(now);
      const readAt = new Date(now - 3_600_000).toISOString();

      const vehicles = Array.from({ length: 900 }, (_, i) =>
        makeVehicle("urgiis", "higgins", i, readAt),
      );

      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      const events: string[] = [];
      const recordedDiagnostics: import("./run-diagnostics.ts").RunDiagnostics[] = [];

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            events.push("clear");
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const clock = spyOn(Date, "now").mockReturnValue(now);

      try {
        const outcome = yield* runSourceDailyIngestion({
          source: "urgiis",
          day,
          runId: "urg-partial-publish",
          progressStore,
          runner: {
            runChunk: () =>
              Effect.succeed({
                source: "urgiis",
                status: "complete",
                terminal: true,
                cursor: {
                  source: "urgiis",
                  phase: "complete",
                  completed: [
                    { code: "higgins", accepted: 900 },
                    { code: "chucks", blocked: "Chucks closing badge drift 12 exceeded limit 5" },
                  ],
                },
                pagesProcessed: 1,
                raw: vehicles.length,
                processed: vehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles,
                yards: [makeYard("urgiis", "higgins", "Higgins")],
                observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
                errors: [],
                warnings: ["Chucks preserved due to closing badge drift"],
              }),
          },
          // Simulate a failing diagnostic sink; publication must still succeed cleanly.
          onDiagnostics: (diag) =>
            Effect.suspend(() => {
              events.push("diagnostics");
              recordedDiagnostics.push(diag);

              return Effect.fail(new Error("Simulated R2 write outage"));
            }),
        });

        expect(outcome).toMatchObject({ status: "published", accepted: 900, yards: 1 });
        expect((yield* liveUrgCounts)["chucks"]).toBe(900);
        expect(events).toEqual(["diagnostics", "clear"]);
        expect(recordedDiagnostics).toHaveLength(1);
        expect(recordedDiagnostics[0]).toMatchObject({
          source: "urgiis",
          day,
          runId: "urg-partial-publish",
          outcome: "published",
          acceptedYards: ["higgins"],
          preservedYards: ["chucks"],
          yardIssues: [
            {
              code: "chucks",
              disposition: "blocked",
              reason: "Chucks closing badge drift 12 exceeded limit 5",
            },
          ],
          warnings: ["Chucks preserved due to closing badge drift"],
        });
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

test("persists accumulated yard issues and chunk errors before clearing progress on fatal chunk failure", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const day = utcDay(Date.now());
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      const events: string[] = [];
      const recordedDiagnostics: import("./run-diagnostics.ts").RunDiagnostics[] = [];

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            events.push("clear");
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      let calls = 0;

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "aero-fatal-chunk",
        progressStore,
        runner: {
          runChunk: () => {
            calls += 1;

            if (calls === 1) {
              return Effect.succeed({
                source: "aero",
                status: "paused",
                terminal: false,
                cursor: { page: 2 },
                pagesProcessed: 1,
                raw: 10,
                processed: 10,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
                warnings: ["Page 1 had 2 missing year badges"],
                yardIssues: [
                  {
                    code: "chicago",
                    disposition: "preserved",
                    reason: "Partial page warning before failure",
                  },
                ],
              });
            }

            return Effect.succeed({
              source: "aero",
              status: "failed",
              terminal: false,
              failureKind: "deterministic",
              cursor: { page: 2 },
              pagesProcessed: 0,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: ["Aero listing HTML structure changed on page 2"],
            });
          },
        },
        onDiagnostics: (diag) =>
          Effect.sync(() => {
            events.push("diagnostics");
            recordedDiagnostics.push(diag);
          }),
      });

      expect(outcome.status).toBe("rejected");
      expect(events).toEqual(["diagnostics", "clear"]);
      expect(recordedDiagnostics).toHaveLength(1);
      expect(recordedDiagnostics[0]).toMatchObject({
        source: "aero",
        day,
        runId: "aero-fatal-chunk",
        outcome: "rejected",
        error: "Aero listing HTML structure changed on page 2",
        yardIssues: [
          {
            code: "chicago",
            disposition: "preserved",
            reason: "Partial page warning before failure",
          },
        ],
        warnings: ["Page 1 had 2 missing year badges"],
        errors: ["Aero listing HTML structure changed on page 2"],
      });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

/** The statements a finished crawl's publish can lose its connection on. The lost
 * reply commits the publication and then drops the answer to COMMIT. */
const databaseFailures = {
  "yard guard": /FROM inventory\.source_census_published_yard y/u,
  "known yards": /SELECT code FROM \(\s+SELECT code FROM inventory\.yard/u,
  open: /INSERT INTO inventory\.source_census AS c/u,
  stage: /INSERT INTO inventory\.source_census_part/u,
  publish: /LOCK TABLE inventory\.publication_bootstrap/u,
  "lost reply": /^COMMIT$/u,
  "attempt end": /UPDATE inventory\.ingestion_source_day\s+SET (?:published|validation_rejected)/u,
} as const;

type DatabaseFailure = keyof typeof databaseFailures;

/** One day whose crawl is a single finished chunk of `count` cars, over a database
 * and a checkpoint store that fail where a test asks. With `firstChunk`, that many
 * cars are saved by an earlier pass, in a crawl order that is not VIN order. */
const setupPublishFailures = Effect.fnUntraced(function* (
  count = 1000,
  options: {
    readonly source?: "aero" | "urgiis";
    readonly firstChunk?: number;
    readonly partSize?: number;
    /** Cars listed yesterday whose rows today's crawl could not read or place. */
    readonly unplaced?: number;
  } = {},
) {
  const { source = "aero", firstChunk, partSize, unplaced = 0 } = options;
  yield* setupSchema;
  const sql = yield* SqlClient.SqlClient;
  const { pglite } = yield* PgliteClient.PgliteClient;
  const day = new Date().toISOString().slice(0, 10);
  const yard = makeYard(source, source === "aero" ? "chicago" : "higgins", "Yard");
  const listedAt = new Date().toISOString();
  const firstIndex = firstChunk === undefined ? 0 : 300;

  const vehicles = Array.from({ length: count }, (_, i) =>
    makeVehicle(source, yard.code, (i + firstIndex) % count, listedAt),
  );

  const yesterday = Date.now() - 86_400_000;

  const unread = Array.from({ length: unplaced }, (_, i) =>
    makeVehicle(source, yard.code, 9000 + i, new Date(yesterday).toISOString()),
  );

  if (unread.length > 0)
    yield* sql.withTransaction(
      reconcileYardInventory(
        { yards: [yard], vehicles: unread, observedVins: unread.map((v) => v.vin) },
        yesterday,
        { source, code: yard.code, keepsOwner: () => false },
      ),
    );

  const objects = new Map<string, string>();
  let failedPut: string | null = null;
  let loads = 0;
  let failedLoad: number | null = null;

  // The real R2 format, so a resumed census has the digests its plan was sealed with.
  const bucket: HandoffBucket = {
    put: (key, value) =>
      Effect.suspend(() => {
        if (failedPut !== null && key.endsWith(failedPut)) {
          failedPut = null;

          return Effect.fail(new Error("R2 put failed"));
        }

        return Effect.sync(() =>
          objects.set(key, value instanceof Uint8Array ? new TextDecoder().decode(value) : value),
        );
      }),
    get: (key) =>
      Effect.sync(() => {
        const text = objects.get(key);

        return text === undefined ? null : { text: () => Effect.succeed(text) };
      }),
  };

  const readCheckpoint = readProgressCheckpoint(bucket, day, source);
  const cursors: TerminalCursorRecord[] = [];
  const handoffs: HandoffSnapshot[] = [];
  const terminalFailures: TerminalSourceFailure[] = [];
  let failure: { readonly at: DatabaseFailure; left: number; readonly code: string } | null = null;
  let slow: { readonly at: DatabaseFailure; readonly ms: number } | null = null;
  let sealed = false;
  let crawls = 0;

  const query = pglite.query.bind(pglite);

  pglite.query = async <T>(...args: Parameters<typeof query>) => {
    const [statement] = args;
    const matches = failure !== null && databaseFailures[failure.at].test(statement);
    const lost = failure?.at === "lost reply";

    if (slow !== null && databaseFailures[slow.at].test(statement)) await Bun.sleep(slow.ms);

    if (failure === null || failure.left === 0 || !matches || (lost && !sealed)) {
      if (/UPDATE inventory\.source_census SET receipt/u.test(statement)) sealed = true;

      return query<T>(...args);
    }

    failure.left -= 1;

    if (lost) await query<T>(...args);

    throw Object.assign(new Error("Connection terminated unexpectedly"), { code: failure.code });
  };

  return {
    day,
    checkpoint: readCheckpoint.pipe(
      Effect.map((result) => (result.status === "found" ? result.checkpoint : null)),
    ),
    cursors,
    handoffs,
    terminalFailures,
    crawls: () => crawls,
    objects,
    /** Fails the next put of the checkpoint object whose key ends this way. */
    failPut: (suffix: string) => {
      failedPut = suffix;
    },
    /** Fails the nth checkpoint read from now, which the Worker reports as no checkpoint. */
    failLoad: (nth: number) => {
      failedLoad = loads + nth;
    },
    failAt: (at: DatabaseFailure, times = 1, code = "08006") => {
      failure = { at, left: times, code };
    },
    slowAt: (at: DatabaseFailure | null, ms = 0) => {
      slow = at === null ? null : { at, ms };
    },
    run: (
      runId: string,
      deadlineMs?: number,
      extra?: Pick<
        Parameters<typeof runSourceDailyIngestion>[0],
        "saveCensus" | "hardDeadlineMs" | "publishHardDeadlineBufferMs"
      >,
    ) => {
      const params: Parameters<typeof runSourceDailyIngestion>[0] = {
        source,
        day,
        runId,
        runner: {
          runChunk: (request) => {
            crawls += 1;
            const first = firstChunk !== undefined && request.cursor === undefined;
            const cars = first ? vehicles.slice(0, firstChunk) : vehicles.slice(firstChunk ?? 0);

            const chunk = {
              source,
              cursor: { page: first ? 0 : 1 },
              pagesProcessed: 1,
              raw: cars.length,
              processed: cars.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: cars,
              yards: [yard],
              observedVins: [
                ...cars.map((v) => ({ vin: v.vin, locationCode: yard.code })),
                ...unread.map((v) => ({ vin: v.vin, locationCode: UNPLACED_LOCATION })),
              ],
              errors: [],
            };

            return Effect.succeed(
              first
                ? { ...chunk, status: "paused" as const, terminal: false, retryAfterMs: 1000 }
                : { ...chunk, status: "complete" as const, terminal: true },
            );
          },
        },
        progressStore: {
          load: () =>
            Effect.suspend(() => {
              loads += 1;

              return loads === failedLoad
                ? Effect.succeed({ status: "missing" } as const)
                : readCheckpoint;
            }),
          // The Worker carries on after a failed save.
          save: (cp) =>
            storeProgressCheckpoint(bucket, cp, partSize).pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            ),
          clear: (d, s) => clearProgressCheckpoint(bucket, d, s).pipe(Effect.orDie),
        },
        onTerminalCursor: (record) => Effect.sync(() => void cursors.push(record)),
        onPublished: (snapshot) => Effect.sync(() => void handoffs.push(snapshot)),
        onTerminalFailure: (failed) => Effect.sync(() => void terminalFailures.push(failed)),
        ...extra,
      };

      return runSourceDailyIngestion(deadlineMs === undefined ? params : { ...params, deadlineMs });
    },
    /** Moves the attempt `ms` into the past and reports whether the scheduler picks it up. */
    dueAfter: Effect.fnUntraced(function* (ms: number) {
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${ms}, last_completed_at = last_completed_at - ${ms}
        WHERE source = ${source} AND day = ${day}::date`;

      return (
        dueSources({
          days: yield* listSourceDays(day),
          enabledSources: [source],
          pausedSources: new Set(),
          nowMs: Date.now(),
        }).length === 1
      );
    }),
    row: Effect.map(listSourceDays(day), (days) => days.find((row) => row.source === source)),
    published: Effect.gen(function* () {
      const [counts] = yield* sql<{ receipts: number; publications: number; vehicles: number }>`
        SELECT (SELECT count(*)::integer FROM inventory.source_census WHERE receipt IS NOT NULL) AS receipts,
          (SELECT count(*)::integer FROM inventory.crawl_publication) AS publications,
          (SELECT count(*)::integer FROM inventory.vehicle WHERE missing_since_at IS NULL) AS vehicles`;

      return counts;
    }),
  };
});

for (const at of ["open", "stage", "publish", "lost reply"] as const) {
  test(`a finished crawl publishes on the next pass after a database failure (${at})`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const aero = yield* setupPublishFailures();
        aero.failAt(at);

        const first = yield* aero.run("first");
        expect(first).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
        expect(yield* aero.checkpoint).not.toBeNull();
        expect(yield* aero.row).toMatchObject({ validationRejected: false, failedAttempts: 0 });
        expect(aero.cursors).toEqual([]);

        expect(yield* aero.dueAfter(60_000)).toBe(true);

        const second = yield* aero.run("second");
        expect(second).toMatchObject({ status: "published", accepted: 1000, yards: 1 });
        expect(aero.crawls()).toBe(1);
        expect(yield* aero.checkpoint).toBeNull();
        expect(yield* aero.row).toMatchObject({ published: true, failedAttempts: 0 });
        expect(yield* aero.published).toEqual({ receipts: 1, publications: 1, vehicles: 1000 });
        expect(aero.cursors).toMatchObject([{ runId: "first", terminalCursor: { page: 1 } }]);
        expect(aero.handoffs).toMatchObject([
          { runId: "first", uniqueVehicles: 1000, terminalCursor: { page: 1 } },
        ]);
        expect(aero.handoffs[0]?.vehicles).toHaveLength(1000);
        expect(aero.handoffs[0]?.observedVins).toHaveLength(1000);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);
}

for (const code of ["40P01", "40001", "57014"]) {
  test(`a crawl saved beside the database tries again within a minute after a ${code}`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const aero = yield* setupPublishFailures();
        const reports: string[] = [];

        const saveCensus = saveBesideDatabase(yield* inProcessSaveWorker, (_source, problem) =>
          Effect.sync(() => void reports.push(problem)),
        );

        aero.failAt("publish", 3, code);

        for (const pass of ["first", "second", "third"]) {
          expect(yield* aero.run(pass, undefined, { saveCensus })).toMatchObject({
            status: "held",
            error: CHECKPOINT_RESUME_ERROR,
          });
          expect(yield* aero.dueAfter(60_000)).toBe(true);
        }

        expect(yield* aero.row).toMatchObject({ validationRejected: false, failedAttempts: 0 });
        expect(yield* aero.run("last", undefined, { saveCensus })).toMatchObject({
          status: "published",
          accepted: 1000,
        });
        expect(aero.crawls()).toBe(1);
        expect(aero.terminalFailures).toEqual([]);
        expect(reports).toEqual([]);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);
}

test("a crawl is saved at once when only the save Worker cannot reach the database", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const aero = yield* setupPublishFailures();
      const reports: string[] = [];

      const saveCensus = saveBesideDatabase(yield* inProcessSaveWorker, (_source, problem) =>
        Effect.sync(() => void reports.push(problem)),
      );

      aero.failAt("publish");
      expect(yield* aero.run("only", undefined, { saveCensus })).toMatchObject({
        status: "published",
        accepted: 1000,
      });
      expect(yield* aero.published).toEqual({ receipts: 1, publications: 1, vehicles: 1000 });
      expect(reports).toEqual(["The save Worker gave no answer."]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("a save beside the database rolls back before the crawler's deadline, and never appears later", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const aero = yield* setupPublishFailures();
      const saveCensus = saveBesideDatabase(yield* inProcessSaveWorker, () => Effect.void);
      aero.slowAt("publish", 6_000);

      const first = yield* aero.run("first", undefined, {
        saveCensus,
        hardDeadlineMs: Date.now() + 9_000,
        publishHardDeadlineBufferMs: 10,
      });

      expect(first).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
      const none = { receipts: 0, publications: 0, vehicles: 0 };
      expect(yield* aero.published).toEqual(none);
      yield* Effect.sleep("7 seconds");
      expect(yield* aero.published).toEqual(none);

      aero.slowAt(null);
      expect(yield* aero.dueAfter(60_000)).toBe(true);
      expect(yield* aero.run("second", undefined, { saveCensus })).toMatchObject({
        status: "published",
        accepted: 1000,
      });
      expect(aero.crawls()).toBe(1);
      expect(aero.cursors).toMatchObject([{ runId: "first" }]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

for (const failures of [1, 2, 3]) {
  test(`a listed car with no known yard stays listed when the yard lookup fails ${failures} times`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const aero = yield* setupPublishFailures(1000, { unplaced: 1 });
        aero.failAt("known yards", failures);

        for (let pass = 0; pass < failures; pass += 1) {
          expect((yield* aero.run(`pass-${pass}`)).status).toBe("held");
          expect(yield* aero.dueAfter(60_000)).toBe(true);
        }

        expect(yield* aero.run("last")).toMatchObject({ status: "published", accepted: 1000 });
        expect(aero.crawls()).toBe(1);
        expect(yield* aero.checkpoint).toBeNull();
        expect(yield* aero.published).toEqual({ receipts: 1, publications: 1, vehicles: 1001 });
        expect(aero.handoffs[0]?.observedVins).toHaveLength(1001);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);
}

test("a placed VIN stays placed when the publish after it fails", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const aero = yield* setupPublishFailures(1000, { unplaced: 1 });
      aero.failAt("open");
      expect((yield* aero.run("first")).status).toBe("held");
      expect(yield* aero.dueAfter(60_000)).toBe(true);

      expect(yield* aero.run("second")).toMatchObject({ status: "published", accepted: 1000 });
      expect(yield* aero.published).toEqual({ receipts: 1, publications: 1, vehicles: 1001 });
      expect(aero.handoffs).toMatchObject([{ runId: "first" }]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

for (const at of ["publish", "lost reply"] as const) {
  test(`a deferred publish keeps its checkpoint through a database failure (${at})`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const aero = yield* setupPublishFailures();

        expect((yield* aero.run("first", Date.now() - 1)).status).toBe("held");
        expect(yield* aero.dueAfter(60_000)).toBe(true);
        aero.failAt(at);

        const second = yield* aero.run("second");
        expect(second).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
        expect(yield* aero.checkpoint).toMatchObject({
          cursor: { page: 1 },
          pendingPublish: { runId: "first" },
        });
        expect(aero.cursors).toEqual([]);
        expect(yield* aero.dueAfter(60_000)).toBe(true);

        const third = yield* aero.run("third");
        expect(third).toMatchObject({ status: "published", accepted: 1000, yards: 1 });
        expect(aero.crawls()).toBe(1);
        expect(yield* aero.checkpoint).toBeNull();
        expect(yield* aero.row).toMatchObject({ published: true, failedAttempts: 0 });
        expect(yield* aero.published).toEqual({ receipts: 1, publications: 1, vehicles: 1000 });
        expect(aero.cursors).toMatchObject([{ runId: "first", terminalCursor: { page: 1 } }]);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);
}

for (const [count, status] of [
  [1000, "published"],
  [5, "rejected"],
] as const) {
  test(`a ${status} attempt is still recorded when its first write fails`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const aero = yield* setupPublishFailures(count);
        aero.failAt("attempt end");

        expect((yield* aero.run("only")).status).toBe(status);

        const row = yield* aero.row;
        expect(row?.lastCompletedAt).not.toBeNull();
        expect(row).toMatchObject({
          published: status === "published",
          validationRejected: status === "rejected",
        });
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);
}

test("a publish that keeps failing with retryable SqlError preserves checkpoint, backs off progressively, and escalates past the internal retry cap", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const aero = yield* setupPublishFailures();
      aero.failAt("publish", Number.POSITIVE_INFINITY);

      // 1. First 4 passes retry via the 15s checkpoint resume with 0 failedAttempts.
      for (let pass = 0; pass < 4; pass += 1) {
        const outcome = yield* aero.run(`pass-cp-${pass}`);
        expect(outcome.status).toBe("held");
        expect(yield* aero.dueAfter(60_000)).toBe(true);
      }

      // 2. Next 4 passes back off progressively (2m -> 5m -> 15m -> 30m) with 0 failedAttempts.
      for (let retry = 1; retry <= MAX_CONSECUTIVE_INTERNAL_RETRIES; retry += 1) {
        const outcome = yield* aero.run(`pass-int-${retry}`);
        expect(outcome.status).toBe("held");
        const expectedDelay = INTERNAL_RETRY_BACKOFF_MS[retry - 1] ?? INTERNAL_RETRY_DELAY_MS;
        expect(yield* aero.dueAfter(expectedDelay - 60_000)).toBe(false);
        expect(yield* aero.dueAfter(60_000)).toBe(true);
      }

      expect(yield* aero.row).toMatchObject({
        validationRejected: false,
        failedAttempts: 0,
      });
      expect(aero.terminalFailures).toEqual([]);

      // 3. 5th zero-progress internal DB failure escalates to 2h spacing and increments failedAttempts.
      const escalated = yield* aero.run("pass-escalated");
      expect(escalated.status).toBe("held");
      expect(yield* aero.dueAfter(30 * 60_000)).toBe(false);
      expect(yield* aero.dueAfter(RETRY_DELAY_MS - 30 * 60_000)).toBe(true);
      expect(yield* aero.row).toMatchObject({
        validationRejected: false,
        failedAttempts: 1,
      });
      expect(aero.crawls()).toBe(1);
      expect(yield* aero.checkpoint).not.toBeNull();
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

test("a non-retryable SqlError during publish immediately counts as external (2h wait, no rapid loop, alerts at 3)", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const { pglite } = yield* PgliteClient.PgliteClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();
      const yard = makeYard("aero", "chicago", "Aero");
      const listedAt = new Date(nowMs - 60_000).toISOString();

      const vehicles = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", "chicago", i, listedAt),
      );

      const checkpoints = new Map<string, ProgressCheckpoint>();

      const progressStore = {
        load: (d: string, s: string) => readMapCheckpoint(checkpoints, d, s),
        save: (cp: ProgressCheckpoint) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d: string, s: string) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const originalQuery = pglite.query.bind(pglite);

      pglite.query = async <T>(...args: Parameters<typeof originalQuery>) => {
        const [statement] = args;

        if (/LOCK TABLE inventory\.publication_bootstrap/u.test(statement)) {
          throw Object.assign(new Error("duplicate key value violates unique constraint"), {
            code: "23505",
            constraint: "source_census_pkey",
          });
        }

        return originalQuery<T>(...args);
      };

      const alerts: TerminalSourceFailure[] = [];

      const runner: ChunkRunner = {
        runChunk: () =>
          Effect.succeed({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 1 },
            pagesProcessed: 1,
            raw: vehicles.length,
            processed: vehicles.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles,
            yards: [yard],
            observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: "chicago" })),
            errors: [],
          }),
      };

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: `non-retryable-sql-${attempt}`,
          runner,
          progressStore,
          onTerminalFailure: (f) =>
            Effect.sync(() => {
              alerts.push(f);
            }),
        });

        expect(outcome).toMatchObject({
          status: "held",
          error: expect.stringContaining("Non-retryable SQL error (UniqueViolation)"),
        });
        const [row] = yield* listSourceDays(day);
        expect(row?.failedAttempts).toBe(attempt);

        // Must NOT be due at 60s or 2m; requires full 2h external wait.
        expect(
          dueSources({
            days: row ? [row] : [],
            enabledSources: ["aero"],
            pausedSources: new Set(),
            nowMs: (row?.lastCompletedAt ?? nowMs) + INTERNAL_RETRY_DELAY_MS,
          }),
        ).toEqual([]);
        expect(
          dueSources({
            days: row ? [row] : [],
            enabledSources: ["aero"],
            pausedSources: new Set(),
            nowMs: (row?.lastCompletedAt ?? nowMs) + RETRY_DELAY_MS,
          }),
        ).toEqual(["aero"]);

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - ${RETRY_DELAY_MS + 1_000},
              last_completed_at = last_completed_at - ${RETRY_DELAY_MS + 1_000}
          WHERE source = 'aero' AND day = ${day}::date`;
      }

      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.failedAttempts).toBe(EXTERNAL_FAILURE_ALERT_THRESHOLD);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("a census conflict found while retrying a failed publish is still rejected", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      // 500 cars is below half of Aero's 1100 prior (550), so publishSourceCensus
      // rejects with SourceCensusConflict while staying within the 60% per-yard drop guard.
      const aero = yield* setupPublishFailures(500);
      aero.failAt("publish");

      expect((yield* aero.run("first")).status).toBe("held");
      expect(yield* aero.dueAfter(60_000)).toBe(true);

      const second = yield* aero.run("second");
      expect(second.status).toBe("rejected");
      expect(second).toMatchObject({ error: expect.stringContaining("SourceCensusConflict") });
      expect(yield* aero.checkpoint).toBeNull();
      expect(aero.cursors).toEqual([]);
      expect(yield* aero.row).toMatchObject({ validationRejected: true, published: false });
      expect(yield* aero.dueAfter(7_200_000)).toBe(false);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

for (const put of ["part-0.json", "part-1.json", "aero.json"]) {
  test(`a finished crawl whose checkpoint save fails at ${put} still publishes every car`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const aero = yield* setupPublishFailures(1500, { firstChunk: 1400, partSize: 1000 });

        expect((yield* aero.run("first")).status).toBe("held");
        expect((yield* aero.checkpoint)?.vehicles).toHaveLength(1400);
        expect(yield* aero.dueAfter(60_000)).toBe(true);

        aero.failAt("open");
        aero.failPut(put);
        expect((yield* aero.run("second")).status).toBe("held");
        expect(yield* aero.dueAfter(60_000)).toBe(true);

        const third = yield* aero.run("third");
        expect(third).toMatchObject({ status: "published", accepted: 1500 });
        expect(yield* aero.published).toEqual({ receipts: 1, publications: 1, vehicles: 1500 });
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);
}

test("a saved crawl that differs from its sealed census is crawled again, not published", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const aero = yield* setupPublishFailures(1500, { partSize: 1000 });
      aero.failAt("open");
      expect((yield* aero.run("first")).status).toBe("held");
      expect(yield* aero.dueAfter(60_000)).toBe(true);

      // Another crawl of the day got as far as this part before its own save failed.
      const key = `progress/v2/${aero.day}/aero.part-1.json`;
      const cars: unknown = JSON.parse(aero.objects.get(key) ?? "null");
      aero.objects.set(key, JSON.stringify(Array.isArray(cars) ? cars.slice(100) : null));

      expect((yield* aero.run("second")).status).toBe("held");
      expect(yield* aero.published).toEqual({ receipts: 0, publications: 0, vehicles: 0 });
      expect(yield* aero.checkpoint).toBeNull();
      expect(yield* aero.dueAfter(7_200_000)).toBe(true);

      const third = yield* aero.run("third");
      expect(third).toMatchObject({ status: "published", accepted: 1500 });
      expect(aero.crawls()).toBe(2);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

for (const [at, failures] of [
  ["stage", 1],
  ["publish", 2],
] as const) {
  test(`a held URG publish survives another source taking a car (${at}, ${failures} failures)`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const urg = yield* setupPublishFailures(1100, { source: "urgiis" });
        yield* seedUrg;
        yield* publishUrg(Date.now() - 86_400_000, { higgins: 1_100, chucks: 900 });
        urg.failAt(at);
        expect((yield* urg.run("first")).status).toBe("held");

        // Aero ranks above URG and lists the last of its Higgins cars.
        const listedAt = new Date().toISOString();

        const cars = Array.from({ length: 600 }, (_, i) =>
          makeVehicle("aero", "chicago", 1_099 + i, listedAt),
        );

        const sibling = yield* runSourceDailyIngestion({
          source: "aero",
          day: urg.day,
          runId: "sibling",
          runner: {
            runChunk: () =>
              Effect.succeed({
                source: "aero",
                status: "complete",
                terminal: true,
                cursor: { done: true },
                pagesProcessed: 1,
                raw: cars.length,
                processed: cars.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: cars,
                yards: [makeYard("aero", "chicago", "Aero Auto Parts")],
                observedVins: [],
                errors: [],
              }),
          },
        });

        expect(sibling.status).toBe("published");
        expect(yield* liveUrgCounts).toEqual({ higgins: 1_099, chucks: 900 });

        for (let pass = 1; pass < failures; pass += 1) {
          expect(yield* urg.dueAfter(60_000)).toBe(true);
          urg.failAt(at);
          expect((yield* urg.run("second")).status).toBe("held");
        }

        expect(yield* urg.dueAfter(60_000)).toBe(true);

        const last = yield* urg.run(failures === 1 ? "second" : "third");
        expect(last).toMatchObject({ status: "published", accepted: 1100 });
        expect(urg.crawls()).toBe(1);
        expect(yield* urg.checkpoint).toBeNull();
        expect(yield* urg.row).toMatchObject({ published: true, validationRejected: false });
        expect(urg.cursors).toMatchObject([{ runId: "second", terminalCursor: { page: 1 } }]);
        expect(urg.handoffs).toMatchObject([{ runId: "second", uniqueVehicles: 1100 }]);
        expect(yield* liveUrgCounts).toEqual({ higgins: 1_099, chucks: 900 });
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 60_000);
}

for (const [nth, status] of [
  [1, "already_published"],
  [2, "published"],
] as const) {
  test(`a published day is not crawled again when checkpoint read ${nth} fails`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const aero = yield* setupPublishFailures();
        aero.failAt("lost reply");
        expect((yield* aero.run("first")).status).toBe("held");
        expect(yield* aero.dueAfter(60_000)).toBe(true);

        aero.failLoad(nth);
        expect((yield* aero.run("second")).status).toBe(status);
        expect(aero.crawls()).toBe(1);
        expect(yield* aero.row).toMatchObject({ published: true, validationRejected: false });
        expect(yield* aero.published).toEqual({ receipts: 1, publications: 1, vehicles: 1000 });
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);
}

test("an HTTP worker 503 mid-crawl preserves its checkpoint and resumes without burning a failed attempt", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      let chunkCalls = 0;

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const nowIso = new Date().toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, nowIso),
      );

      const runner = containerChunkRunner((body) => {
        chunkCalls += 1;

        if (chunkCalls === 1) {
          return Effect.succeed({
            status: 200,
            runnerLabel: "HTTP worker" as const,
            placement: "remote-IAD",
            text: JSON.stringify({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 2 },
              pagesProcessed: 1,
              raw: 500,
              processed: 500,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: batch.slice(0, 500),
              yards: [yard],
              observedVins: batch
                .slice(0, 500)
                .map((v) => ({ vin: v.vin, locationCode: yard.code })),
              errors: [],
            }),
          });
        }

        if (chunkCalls === 2) {
          return Effect.succeed({
            status: 503,
            runnerLabel: "HTTP worker" as const,
            placement: "remote-IAD",
            upstreamCfRay: "a6f7054a298aa6be-IAD",
            text: "Service Unavailable",
          });
        }

        expect(JSON.parse(body)).toMatchObject({ cursor: { page: 2 } });

        return Effect.succeed({
          status: 200,
          runnerLabel: "HTTP worker" as const,
          placement: "remote-IAD",
          text: JSON.stringify({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 3 },
            pagesProcessed: 1,
            raw: 500,
            processed: 500,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch.slice(500),
            yards: [yard],
            observedVins: batch.slice(500).map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          }),
        });
      });

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "http-worker-503-1",
        runner,
        progressStore,
      });

      expect(first.status).toBe("held");
      expect(chunkCalls).toBe(2);
      expect(checkpoints.get(`${day}:aero`)?.vehicles).toHaveLength(500);

      const [afterFirst] = yield* listSourceDays(day);
      expect(afterFirst?.failedAttempts).toBe(0);
      expect(afterFirst?.lastError).toBe(CHECKPOINT_RESUME_ERROR);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const second = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "http-worker-503-2",
        runner,
        progressStore,
      });

      expect(second.status).toBe("published");
      expect(chunkCalls).toBe(3);
      expect(checkpoints.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("an HTTP worker timeout 503 mid-crawl preserves its checkpoint and resumes without burning a failed attempt", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      let chunkCalls = 0;

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const nowIso = new Date().toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, nowIso),
      );

      const runner = containerChunkRunner((body) => {
        chunkCalls += 1;

        if (chunkCalls === 1) {
          return Effect.succeed({
            status: 200,
            runnerLabel: "HTTP worker" as const,
            placement: "remote-IAD",
            text: JSON.stringify({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 2 },
              pagesProcessed: 1,
              raw: 500,
              processed: 500,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: batch.slice(0, 500),
              yards: [yard],
              observedVins: batch
                .slice(0, 500)
                .map((v) => ({ vin: v.vin, locationCode: yard.code })),
              errors: [],
            }),
          });
        }

        if (chunkCalls === 2) {
          // Matches callHttpWorker's Effect.timeout -> catchCause fallback shape.
          return Effect.succeed({
            status: 503,
            runnerLabel: "HTTP worker" as const,
            text: "Ingestion HTTP runner Worker failed: TimeoutError: Operation timed out after '4m'",
          });
        }

        expect(JSON.parse(body)).toMatchObject({ cursor: { page: 2 } });

        return Effect.succeed({
          status: 200,
          runnerLabel: "HTTP worker" as const,
          placement: "remote-IAD",
          text: JSON.stringify({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 3 },
            pagesProcessed: 1,
            raw: 500,
            processed: 500,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch.slice(500),
            yards: [yard],
            observedVins: batch.slice(500).map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          }),
        });
      });

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "http-worker-timeout-1",
        runner,
        progressStore,
      });

      expect(first.status).toBe("held");
      expect(chunkCalls).toBe(2);
      expect(checkpoints.get(`${day}:aero`)?.vehicles).toHaveLength(500);

      const [afterFirst] = yield* listSourceDays(day);
      expect(afterFirst?.failedAttempts).toBe(0);
      expect(afterFirst?.lastError).toBe(CHECKPOINT_RESUME_ERROR);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const second = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "http-worker-timeout-2",
        runner,
        progressStore,
      });

      expect(second.status).toBe("published");
      expect(chunkCalls).toBe(3);
      expect(checkpoints.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("an HTTP worker 400 Unknown ingestion source on chunk 1 defers during rollout instead of rejecting", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowIso = new Date().toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      const batch = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, nowIso),
      );

      let calls = 0;

      const runner = containerChunkRunner(() => {
        calls += 1;

        if (calls === 1) {
          return Effect.succeed({
            status: 400,
            runnerLabel: "HTTP worker" as const,
            placement: "remote-IAD",
            text: JSON.stringify({ error: "Unknown ingestion source." }),
          });
        }

        return Effect.succeed({
          status: 200,
          runnerLabel: "HTTP worker" as const,
          placement: "remote-IAD",
          text: JSON.stringify({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 1 },
            pagesProcessed: 1,
            raw: batch.length,
            processed: batch.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: batch,
            yards: [yard],
            observedVins: batch.map((v) => ({ vin: v.vin, locationCode: yard.code })),
            errors: [],
          }),
        });
      });

      const first = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "http-worker-400-1",
        runner,
      });

      expect(first.status).toBe("held");
      expect(calls).toBe(1);

      const [deferred] = yield* listSourceDays(day);
      expect(deferred?.validationRejected).toBe(false);
      expect(deferred?.failedAttempts).toBe(0);
      expect(deferred?.lastError).toBe(formatContainerUnavailableCooldownError(1));

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${CONTAINER_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${CONTAINER_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'aero' AND day = ${day}::date`;

      const recovered = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "http-worker-400-2",
        runner,
      });

      expect(recovered.status).toBe("published");
      expect(calls).toBe(2);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("persists deferral diagnostics (status, retryAfter, elapsedMs, kind) into R2 progress and run diagnostics on paused cooldowns", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const now = Date.now();
      const day = utcDay(now);
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      const recordedDiagnostics: import("./run-diagnostics.ts").RunDiagnostics[] = [];

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "aero-timeout-cooldown-1",
        progressStore,
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 5 },
              pagesProcessed: 1,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
              retryAfterMs: 300_000,
              deferral: {
                status: "timeout",
                retryAfter: null,
                elapsedMs: 30_000,
                kind: "transient",
              },
            }),
        },
        onDiagnostics: (diag) =>
          Effect.sync(() => {
            recordedDiagnostics.push(diag);
          }),
      });

      expect(outcome).toMatchObject({
        status: "held",
        error: formatCheckpointCooldownError(300_000, "transient"),
      });

      // Saved R2 checkpoint MUST carry diagnostics (never undefined!)
      const saved = checkpoints.get(`${day}:aero`);
      expect(saved?.diagnostics).toBeDefined();
      expect(saved?.diagnostics?.deferrals).toEqual([
        {
          status: "timeout",
          retryAfter: null,
          elapsedMs: 30_000,
          kind: "transient",
        },
      ]);

      // Run diagnostics sink MUST also persist the cooldown deferral entry.
      expect(recordedDiagnostics).toHaveLength(1);
      expect(recordedDiagnostics[0]).toMatchObject({
        source: "aero",
        day,
        runId: "aero-timeout-cooldown-1",
        outcome: "held",
        deferrals: [
          {
            status: "timeout",
            retryAfter: null,
            elapsedMs: 30_000,
            kind: "transient",
          },
        ],
      });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("calton adopts yesterday's unfinished progress checkpoint across 00:00Z when resumeDays is 1", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const todayMs = Date.parse("2026-12-25T04:05:00Z");
      const today = "2026-12-25" as const;
      const yesterday = "2026-12-24" as const;
      const yard = makeYard("calton", "elkridge", "Calton Auto Parts");

      yield* seedSourceCensusBaseline({
        source: "calton",
        runId: "calton-prior",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 4500,
        sha256: "c".repeat(64),
        yards: [{ code: yard.code, accepted: 4500 }],
      });

      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      const yesterdayCursor = {
        source: "calton",
        version: 1,
        phase: "models",
        day: 20811,
        requests: 168,
      };

      const advancedCursor = {
        source: "calton",
        version: 1,
        phase: "models",
        day: 20811,
        requests: 176,
      };

      checkpoints.set(`${yesterday}:calton`, {
        version: 1,
        source: "calton",
        day: yesterday,
        cursor: yesterdayCursor,
        pagesProcessed: 168,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const seenCursors: unknown[] = [];

      const clock = spyOn(Date, "now").mockReturnValue(todayMs);

      try {
        const outcome = yield* runSourceDailyIngestion({
          source: "calton",
          day: today,
          runId: "calton-resume-after-midnight",
          resumeDays: 1,
          deadlineMs: todayMs,
          progressStore,
          runner: {
            runChunk: (req) => {
              seenCursors.push(req.cursor);

              return Effect.succeed({
                source: "calton",
                status: "paused",
                terminal: false,
                cursor: advancedCursor,
                pagesProcessed: 8,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              });
            },
          },
        });

        expect(outcome).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
        expect(seenCursors).toEqual([yesterdayCursor]);
        expect(checkpoints.has(`${yesterday}:calton`)).toBe(false);
        expect(checkpoints.get(`${today}:calton`)).toMatchObject({
          day: today,
          cursor: advancedCursor,
          pagesProcessed: 176,
        });
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("approved five sources (central, scotts, pyp, byot, pontiac) adopt yesterday's checkpoint within 24h and publish cleanly", async () => {
  const sources = [
    { source: "central", yardCode: "central", vinPrefix: "1CENT", total: 2000 },
    { source: "scotts", yardCode: "scotts", vinPrefix: "1SCOT", total: 350 },
    { source: "pyp", yardCode: "1265", vinPrefix: "1PYPP", total: 5000 },
    { source: "byot", yardCode: "waco", vinPrefix: "1BYOT", total: 1800 },
    { source: "pontiac", yardCode: "pontiac", vinPrefix: "1PONT", total: 450 },
  ] as const;

  const crawlStartMs = Date.parse("2026-12-24T22:00:00Z");
  const todayMs = Date.parse("2026-12-25T04:05:00Z");
  const today = "2026-12-25" as const;
  const yesterday = "2026-12-24" as const;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;

      for (const entry of sources) {
        const yard = makeYard(entry.source, entry.yardCode, `${entry.source} yard`);
        const half = Math.floor(entry.total / 2);

        yield* seedSourceCensusBaseline({
          source: entry.source,
          runId: `${entry.source}-prior`,
          publishedAt: Date.parse("2026-12-20T06:00:00Z"),
          accepted: entry.total,
          sha256: "d".repeat(64),
          yards: [{ code: yard.code, accepted: entry.total }],
        });

        const firstHalf = Array.from({ length: half }, (_, i) => ({
          ...makeVehicle(entry.source, yard.code, i + 1, "2026-12-24T22:00:00Z"),
          vin: `${entry.vinPrefix}000000${String(i + 1).padStart(6, "0")}`,
        }));

        const secondHalf = Array.from({ length: entry.total - half }, (_, i) => ({
          ...makeVehicle(entry.source, yard.code, i + half + 1, "2026-12-25T04:05:00Z"),
          vin: `${entry.vinPrefix}000000${String(i + half + 1).padStart(6, "0")}`,
        }));

        const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
        const yesterdayCursor = { source: entry.source, phase: "in_progress", day: 20811 };

        checkpoints.set(`${yesterday}:${entry.source}`, {
          version: 1,
          source: entry.source,
          day: yesterday,
          crawlStartedAt: crawlStartMs,
          cursor: yesterdayCursor,
          pagesProcessed: 12,
          raw: firstHalf.length,
          processed: firstHalf.length,
          rejected: 0,
          reportedDuplicates: 0,
          yards: [yard],
          vehicles: firstHalf,
          observed: firstHalf.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
        });

        const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
          load: (d, s) => readMapCheckpoint(checkpoints, d, s),
          save: (cp) =>
            Effect.sync(() => {
              checkpoints.set(`${cp.day}:${cp.source}`, cp);

              return true;
            }),
          clear: (d, s) =>
            Effect.sync(() => {
              checkpoints.delete(`${d}:${s}`);
            }),
        };

        const seenCursors: unknown[] = [];
        const clock = spyOn(Date, "now").mockReturnValue(todayMs);

        try {
          const outcome = yield* runSourceDailyIngestion({
            source: entry.source,
            day: today,
            runId: `${entry.source}-carryover-ok`,
            resumeDays: 1,
            progressStore,
            runner: {
              runChunk: (req) => {
                seenCursors.push(req.cursor);

                return Effect.succeed({
                  source: entry.source,
                  status: "complete",
                  terminal: true,
                  cursor: { source: entry.source, phase: "complete" },
                  pagesProcessed: 4,
                  raw: secondHalf.length,
                  processed: secondHalf.length,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: secondHalf,
                  yards: [yard],
                  observedVins: secondHalf.map((v) => ({
                    vin: v.vin,
                    locationCode: v.locationCode,
                  })),
                  errors: [],
                });
              },
            },
          });

          expect(outcome).toMatchObject({
            source: entry.source,
            status: "published",
            accepted: entry.total,
          });
          expect(seenCursors).toEqual([yesterdayCursor]);
          expect(checkpoints.size).toBe(0);
        } finally {
          clock.mockRestore();
        }
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

test("approved five sources discard carried-over checkpoints older than 24h and cleanly restart fresh instead of publishing stale data", async () => {
  const sources = [
    { source: "central", yardCode: "central", vinPrefix: "2CENT", total: 2000 },
    { source: "scotts", yardCode: "scotts", vinPrefix: "2SCOT", total: 350 },
    { source: "pyp", yardCode: "1265", vinPrefix: "2PYPP", total: 5000 },
    { source: "byot", yardCode: "waco", vinPrefix: "2BYOT", total: 1800 },
    { source: "pontiac", yardCode: "pontiac", vinPrefix: "2PONT", total: 450 },
  ] as const;

  // Started 24h + 1m before today's pass.
  const expiredStartMs = Date.parse("2026-12-24T04:04:00Z");
  const todayMs = Date.parse("2026-12-25T04:05:00Z");
  const today = "2026-12-25" as const;
  const yesterday = "2026-12-24" as const;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;

      for (const entry of sources) {
        const yard = makeYard(entry.source, entry.yardCode, `${entry.source} yard`);

        yield* seedSourceCensusBaseline({
          source: entry.source,
          runId: `${entry.source}-prior-stale`,
          publishedAt: Date.parse("2026-12-20T06:00:00Z"),
          accepted: entry.total,
          sha256: "e".repeat(64),
          yards: [{ code: yard.code, accepted: entry.total }],
        });

        const staleVehicles = Array.from({ length: 100 }, (_, i) => ({
          ...makeVehicle(entry.source, yard.code, i + 1, "2026-12-24T04:04:00Z"),
          vin: `${entry.vinPrefix}900000${String(i + 1).padStart(6, "0")}`,
        }));

        const freshVehicles = Array.from({ length: entry.total }, (_, i) => ({
          ...makeVehicle(entry.source, yard.code, i + 1, "2026-12-25T04:05:00Z"),
          vin: `${entry.vinPrefix}000000${String(i + 1).padStart(6, "0")}`,
        }));

        const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

        checkpoints.set(`${yesterday}:${entry.source}`, {
          version: 1,
          source: entry.source,
          day: yesterday,
          crawlStartedAt: expiredStartMs,
          cursor: { source: entry.source, phase: "stale_mid_crawl", day: 20811 },
          pagesProcessed: 25,
          raw: staleVehicles.length,
          processed: staleVehicles.length,
          rejected: 0,
          reportedDuplicates: 0,
          yards: [yard],
          vehicles: staleVehicles,
          observed: staleVehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
        });

        const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
          load: (d, s) => readMapCheckpoint(checkpoints, d, s),
          save: (cp) =>
            Effect.sync(() => {
              checkpoints.set(`${cp.day}:${cp.source}`, cp);

              return true;
            }),
          clear: (d, s) =>
            Effect.sync(() => {
              checkpoints.delete(`${d}:${s}`);
            }),
        };

        const seenCursors: unknown[] = [];
        const clock = spyOn(Date, "now").mockReturnValue(todayMs);

        try {
          const outcome = yield* runSourceDailyIngestion({
            source: entry.source,
            day: today,
            runId: `${entry.source}-stale-restart`,
            resumeDays: 1,
            progressStore,
            runner: {
              runChunk: (req) => {
                seenCursors.push(req.cursor);

                return Effect.succeed({
                  source: entry.source,
                  status: "complete",
                  terminal: true,
                  cursor: { source: entry.source, phase: "complete" },
                  pagesProcessed: 5,
                  raw: freshVehicles.length,
                  processed: freshVehicles.length,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: freshVehicles,
                  yards: [yard],
                  observedVins: freshVehicles.map((v) => ({
                    vin: v.vin,
                    locationCode: v.locationCode,
                  })),
                  errors: [],
                });
              },
            },
          });

          // Must discard the >24h checkpoint, restart from cursor=undefined, and publish only fresh data.
          expect(seenCursors).toEqual([undefined]);
          expect(checkpoints.has(`${yesterday}:${entry.source}`)).toBe(false);
          expect(outcome).toMatchObject({
            source: entry.source,
            status: "published",
            accepted: entry.total,
          });
        } finally {
          clock.mockRestore();
        }
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 60_000);

test("refuses to publish when a carried-over checkpoint crosses 24h during its final chunk and clears stale progress", async () => {
  const crawlStartMs = Date.parse("2026-12-24T12:00:00Z");
  const passStartMs = Date.parse("2026-12-25T11:58:00Z");
  const afterFinalChunkMs = Date.parse("2026-12-25T12:02:00Z");
  const today = "2026-12-25" as const;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const yard = makeYard("central", "central", "Central Auto Parts");

      yield* seedSourceCensusBaseline({
        source: "central",
        runId: "central-prior-cutoff",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 2000,
        sha256: "f".repeat(64),
        yards: [{ code: yard.code, accepted: 2000 }],
      });

      const vehicles = Array.from({ length: 2000 }, (_, i) => ({
        ...makeVehicle("central", yard.code, i + 1, "2026-12-24T12:00:00Z"),
        vin: `3CENT000000${String(i + 1).padStart(6, "0")}`,
      }));

      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      checkpoints.set(`${today}:central`, {
        version: 1,
        source: "central",
        day: today,
        crawlStartedAt: crawlStartMs,
        cursor: { source: "central", phase: "closing", day: 20811 },
        pagesProcessed: 50,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      let now = passStartMs;
      const clock = spyOn(Date, "now").mockImplementation(() => now);

      try {
        const outcome = yield* runSourceDailyIngestion({
          source: "central",
          day: today,
          runId: "central-cross-24h-mid-chunk",
          resumeDays: 1,
          progressStore,
          runner: {
            runChunk: () => {
              now = afterFinalChunkMs;

              return Effect.succeed({
                source: "central",
                status: "complete",
                terminal: true,
                cursor: { source: "central", phase: "complete" },
                pagesProcessed: 1,
                raw: vehicles.length,
                processed: vehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles,
                yards: [yard],
                observedVins: vehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(outcome.status).toBe("held");

        if (outcome.status === "held") expect(outcome.error).toBe(EXPIRED_LIFETIME_RESTART_ERROR);

        expect(checkpoints.has(`${today}:central`)).toBe(false);

        const [dayRow] = yield* listSourceDays(today);

        expect(dayRow?.failedAttempts).toBe(0);
        expect(dayRow !== undefined ? retryDelayMsForDay(dayRow) : null).toBe(
          CHECKPOINT_RESUME_DELAY_MS,
        );
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("discards a same-day carried-over checkpoint once crawlStartedAt exceeds 24h so progress cannot chain indefinitely across days", async () => {
  const crawlStartMs = Date.parse("2026-12-24T08:00:00Z");
  const todayLaterMs = Date.parse("2026-12-25T08:05:00Z");
  const today = "2026-12-25" as const;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const yard = makeYard("scotts", "scotts", "Scott's Used Parts");

      yield* seedSourceCensusBaseline({
        source: "scotts",
        runId: "scotts-prior-chain",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 350,
        sha256: "b".repeat(64),
        yards: [{ code: yard.code, accepted: 350 }],
      });

      const freshVehicles = Array.from({ length: 350 }, (_, i) => ({
        ...makeVehicle("scotts", yard.code, i + 1, "2026-12-25T08:05:00Z"),
        vin: `4SCOT000000${String(i + 1).padStart(6, "0")}`,
      }));

      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      // Already moved to today's key at 04:05Z, now >24h since crawlStartedAt.
      checkpoints.set(`${today}:scotts`, {
        version: 1,
        source: "scotts",
        day: today,
        crawlStartedAt: crawlStartMs,
        cursor: { source: "scotts", phase: "models", day: 20811 },
        pagesProcessed: 18,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const seenCursors: unknown[] = [];
      const clock = spyOn(Date, "now").mockReturnValue(todayLaterMs);

      try {
        const outcome = yield* runSourceDailyIngestion({
          source: "scotts",
          day: today,
          runId: "scotts-no-indefinite-chain",
          resumeDays: 1,
          progressStore,
          runner: {
            runChunk: (req) => {
              seenCursors.push(req.cursor);

              return Effect.succeed({
                source: "scotts",
                status: "complete",
                terminal: true,
                cursor: { source: "scotts", phase: "complete" },
                pagesProcessed: 6,
                raw: freshVehicles.length,
                processed: freshVehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: freshVehicles,
                yards: [yard],
                observedVins: freshVehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(seenCursors).toEqual([undefined]);
        expect(outcome).toMatchObject({ source: "scotts", status: "published", accepted: 350 });
        expect(checkpoints.size).toBe(0);
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("allows up to 5 minutes of clock skew on crawlStartedAt but discards checkpoints more than 5 minutes in the future", async () => {
  const today = "2026-12-25" as const;
  const crawlStartMs = Date.parse("2026-12-25T04:10:00Z");
  const withinSkewMs = crawlStartMs - 60_000;
  const beyondSkewMs = crawlStartMs - 6 * 60_000;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;

      // 1. 1 minute behind crawlStartedAt (within 5m tolerance) => accepted as fresh and resumes checkpoint.
      const scottsYard = makeYard("scotts", "scotts", "Scott's Used Parts");

      yield* seedSourceCensusBaseline({
        source: "scotts",
        runId: "scotts-skew-ok-prior",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 350,
        sha256: "a".repeat(64),
        yards: [{ code: scottsYard.code, accepted: 350 }],
      });

      const scottsVehicles = Array.from({ length: 350 }, (_, i) => ({
        ...makeVehicle("scotts", scottsYard.code, i + 1, "2026-12-25T04:09:00Z"),
        vin: `5SCOT000000${String(i + 1).padStart(6, "0")}`,
      }));

      const okCheckpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      const savedCursor = { source: "scotts", phase: "models", day: 20812 };

      okCheckpoints.set(`${today}:scotts`, {
        version: 1,
        source: "scotts",
        day: today,
        crawlStartedAt: crawlStartMs,
        cursor: savedCursor,
        pagesProcessed: 10,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const okStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(okCheckpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            okCheckpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            okCheckpoints.delete(`${d}:${s}`);
          }),
      };

      const seenOkCursors: unknown[] = [];
      const clockOk = spyOn(Date, "now").mockReturnValue(withinSkewMs);

      try {
        const outcome = yield* runSourceDailyIngestion({
          source: "scotts",
          day: today,
          runId: "scotts-skew-1m-ok",
          resumeDays: 1,
          progressStore: okStore,
          runner: {
            runChunk: (req) => {
              seenOkCursors.push(req.cursor);

              return Effect.succeed({
                source: "scotts",
                status: "complete",
                terminal: true,
                cursor: { source: "scotts", phase: "complete" },
                pagesProcessed: 2,
                raw: scottsVehicles.length,
                processed: scottsVehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: scottsVehicles,
                yards: [scottsYard],
                observedVins: scottsVehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(seenOkCursors).toEqual([savedCursor]);
        expect(outcome).toMatchObject({ source: "scotts", status: "published", accepted: 350 });
      } finally {
        clockOk.mockRestore();
      }

      // 2. 6 minutes behind crawlStartedAt (>5m future skew) => discarded and cleanly restarted from cursor=undefined.
      const pontiacYard = makeYard("pontiac", "pontiac", "Pontiac Yard");

      yield* seedSourceCensusBaseline({
        source: "pontiac",
        runId: "pontiac-skew-bad-prior",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 450,
        sha256: "b".repeat(64),
        yards: [{ code: pontiacYard.code, accepted: 450 }],
      });

      const pontiacVehicles = Array.from({ length: 450 }, (_, i) => ({
        ...makeVehicle("pontiac", pontiacYard.code, i + 1, "2026-12-25T04:04:00Z"),
        vin: `5PONT000000${String(i + 1).padStart(6, "0")}`,
      }));

      const badCheckpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      badCheckpoints.set(`${today}:pontiac`, {
        version: 1,
        source: "pontiac",
        day: today,
        crawlStartedAt: crawlStartMs,
        cursor: { source: "pontiac", phase: "models" },
        pagesProcessed: 10,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const badStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(badCheckpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            badCheckpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            badCheckpoints.delete(`${d}:${s}`);
          }),
      };

      const seenBadCursors: unknown[] = [];
      const clockBad = spyOn(Date, "now").mockReturnValue(beyondSkewMs);

      try {
        const outcome = yield* runSourceDailyIngestion({
          source: "pontiac",
          day: today,
          runId: "pontiac-skew-6m-restart",
          resumeDays: 1,
          progressStore: badStore,
          runner: {
            runChunk: (req) => {
              seenBadCursors.push(req.cursor);

              return Effect.succeed({
                source: "pontiac",
                status: "complete",
                terminal: true,
                cursor: { source: "pontiac", phase: "complete" },
                pagesProcessed: 2,
                raw: pontiacVehicles.length,
                processed: pontiacVehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: pontiacVehicles,
                yards: [pontiacYard],
                observedVins: pontiacVehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(seenBadCursors).toEqual([undefined]);
        expect(outcome).toMatchObject({ source: "pontiac", status: "published", accepted: 450 });
      } finally {
        clockBad.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("chunk work-allowance deferral saves normal 15s CHECKPOINT_RESUME_ERROR while single-page timeout saves short transient cooldown", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const now = Date.now();
      const day = utcDay(now);
      const hollanderYard = makeYard("hollanderstores", "leblancs", "Leblancs Auto");
      const weberYard = makeYard("weberbrothers", "annville", "Weber Brothers Auto");

      yield* seedSourceCensusBaseline({
        source: "hollanderstores",
        runId: "hollander-prior",
        publishedAt: now - 20 * 60 * 60_000,
        accepted: 1000,
        sha256: "a".repeat(64),
        yards: [{ code: hollanderYard.code, accepted: 1000 }],
      });
      yield* seedSourceCensusBaseline({
        source: "weberbrothers",
        runId: "weber-prior",
        publishedAt: now - 20 * 60 * 60_000,
        accepted: 1000,
        sha256: "b".repeat(64),
        yards: [{ code: weberYard.code, accepted: 1000 }],
      });

      const checkpoints = new Map<string, ProgressCheckpoint>();
      const recordedDiagnostics: import("./run-diagnostics.ts").RunDiagnostics[] = [];

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const hollanderOutcome = yield* runSourceDailyIngestion({
        source: "hollanderstores",
        day,
        runId: "hollander-allowance-1",
        progressStore,
        onDiagnostics: (diag) =>
          Effect.sync(() => {
            recordedDiagnostics.push(diag);
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "hollanderstores",
              status: "paused",
              terminal: false,
              cursor: { source: "hollanderstores", phase: "opening", pages: [] },
              pagesProcessed: 0,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [
                "leblancsauto.hollanderstores.com request was not sent because it could not end within this chunk's remaining work allowance (41 s elapsed, 0 s queued).",
              ],
              retryAfterMs: 15_000,
              deferral: {
                status: "timeout",
                retryAfter: null,
                elapsedMs: 41_000,
                kind: "transient",
                message:
                  "leblancsauto.hollanderstores.com request was not sent because it could not end within this chunk's remaining work allowance (41 s elapsed, 0 s queued).",
              },
            }),
        },
      });

      expect(hollanderOutcome).toMatchObject({
        source: "hollanderstores",
        status: "held",
        error: CHECKPOINT_RESUME_ERROR,
      });

      const weberOutcome = yield* runSourceDailyIngestion({
        source: "weberbrothers",
        day,
        runId: "weber-timeout-1",
        progressStore,
        onDiagnostics: (diag) =>
          Effect.sync(() => {
            recordedDiagnostics.push(diag);
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "weberbrothers",
              status: "paused",
              terminal: false,
              cursor: { source: "weberbrothers", phase: "catalog", pages: [] },
              pagesProcessed: 0,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [
                "Weber Brothers is not ready to be read: https://weberbrothersauto.com/vehicles/page/7/?perpage=36 did not finish within 25 seconds.",
              ],
              retryAfterMs: 60_000,
              deferral: {
                status: "timeout",
                retryAfter: null,
                elapsedMs: 25_000,
                kind: "transient",
                message:
                  "Weber Brothers is not ready to be read: https://weberbrothersauto.com/vehicles/page/7/?perpage=36 did not finish within 25 seconds.",
              },
            }),
        },
      });

      expect(weberOutcome).toMatchObject({
        source: "weberbrothers",
        status: "held",
        error: formatCheckpointCooldownError(60_000, "transient"),
      });

      const days = yield* listSourceDays(day);
      const hollanderRow = days.find((row) => row.source === "hollanderstores");
      const weberRow = days.find((row) => row.source === "weberbrothers");

      expect(hollanderRow?.lastError).toBe(CHECKPOINT_RESUME_ERROR);
      expect(hollanderRow?.failedAttempts).toBe(0);
      expect(weberRow?.lastError).toBe(formatCheckpointCooldownError(60_000, "transient"));
      expect(weberRow?.failedAttempts).toBe(0);
      expect(recordedDiagnostics).toHaveLength(2);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("Kernel ledger load retries transient errors and fails closed without running chunks or overwriting ledger on persistent error or corruption", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const today = new Date().toISOString().slice(0, 10);
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const six03Yard = makeYard("six03", "six03", "603 Auto Salvage");

      yield* seedSourceCensusBaseline({
        source: "six03",
        runId: "previous-six03",
        publishedAt: Date.now() - 86_400_000,
        accepted: 500,
        sha256: "a".repeat(64),
        yards: [{ code: "six03", accepted: 500 }],
      });

      const savedCheckpoint: ProgressCheckpoint = {
        version: 1,
        source: "six03",
        day: today,
        cursor: { source: "six03", phase: "details", step: 2 },
        pagesProcessed: 4,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      };

      const checkpoints = new Map<string, ProgressCheckpoint>([
        [`${today}:six03`, savedCheckpoint],
      ]);

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      // Case 1: Persistent read_error -> retries with backoff, holds source, preserves checkpoint,
      // calls runner 0 times (no Kernel browser allocated), calls merge 0 times (never overwrites).
      let loadCalls = 0;
      let mergeCalls = 0;
      let chunkCalls = 0;
      const sleeps: number[] = [];

      const persistentReadErrOutcome = yield* runSourceDailyIngestion({
        source: "six03",
        day: today,
        runId: "six03-ledger-read-error",
        progressStore,
        partIoBackoffMs: [10, 20],
        sleep: (ms) =>
          Effect.sync(() => {
            sleeps.push(ms);
          }),
        kernelUsageStore: {
          reserve: () => Effect.void,
          load: () => {
            loadCalls += 1;

            return Effect.succeed({
              status: "read_error" as const,
              message: "R2 GET 503 Service Unavailable",
            });
          },
          merge: () =>
            Effect.sync(() => {
              mergeCalls += 1;
            }),
        },
        runner: {
          runChunk: () => {
            chunkCalls += 1;

            return Effect.die("runner must never be called when Kernel ledger is unreadable");
          },
        },
      });

      expect(loadCalls).toBe(3);
      expect(sleeps).toEqual([10, 20]);
      expect(chunkCalls).toBe(0);
      expect(mergeCalls).toBe(0);
      expect(persistentReadErrOutcome).toMatchObject({
        status: "held",
        error: expect.stringContaining("storage unavailable 1/6"),
      });
      expect(checkpoints.has(`${today}:six03`)).toBe(true);

      // Advance past the 60s storage-unavailable cooldown before Case 2.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'six03' AND day = ${today}::date`;

      // Case 2: Corrupt ledger -> holds immediately without running chunks or overwriting ledger.
      let corruptMergeCalls = 0;
      let corruptChunkCalls = 0;

      const corruptOutcome = yield* runSourceDailyIngestion({
        source: "six03",
        day: today,
        runId: "six03-ledger-corrupt",
        progressStore,
        partIoBackoffMs: [10, 20],
        sleep: () => Effect.void,
        kernelUsageStore: {
          reserve: () => Effect.void,
          load: () =>
            Effect.succeed({
              status: "corrupt" as const,
              reason: "Invalid JSON in Kernel usage ledger payload",
            }),
          merge: () =>
            Effect.sync(() => {
              corruptMergeCalls += 1;
            }),
        },
        runner: {
          runChunk: () => {
            corruptChunkCalls += 1;

            return Effect.die("runner must never be called when Kernel ledger is corrupt");
          },
        },
      });

      expect(corruptChunkCalls).toBe(0);
      expect(corruptMergeCalls).toBe(0);
      expect(corruptOutcome.status).toBe("held");
      expect(checkpoints.has(`${today}:six03`)).toBe(true);

      // Advance past the 60s storage-unavailable cooldown before next pass.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'six03' AND day = ${today}::date`;

      // Case 3: Transient read_error then found -> retries and delivers loaded ledger entries (not []).
      let transientAttempts = 0;
      const seenSourceContexts: unknown[] = [];

      const recoveredEntries = [
        {
          id: "carryover-six03",
          source: "six03" as const,
          mode: "headless" as const,
          startedAt: Date.now() - 3_600_000,
          endedAt: Date.now() - 3_500_000,
        },
      ];

      const six03Vehicles = Array.from({ length: 500 }, (_, i) => ({
        ...makeVehicle("six03", "six03", i + 1, arrivalIso),
        vin: `6SIX0300000${String(i + 1).padStart(6, "0")}`,
      }));

      const transientOutcome = yield* runSourceDailyIngestion({
        source: "six03",
        day: today,
        runId: "six03-ledger-transient-recovery",
        progressStore,
        partIoBackoffMs: [5, 10],
        sleep: () => Effect.void,
        kernelUsageStore: {
          reserve: () => Effect.void,
          load: () => {
            transientAttempts += 1;

            if (transientAttempts < 3) {
              return Effect.succeed({
                status: "read_error" as const,
                message: "transient R2 503",
              });
            }

            return Effect.succeed({
              status: "found" as const,
              entries: recoveredEntries,
            });
          },
          merge: () => Effect.void,
        },
        runner: {
          runChunk: (req) => {
            seenSourceContexts.push(req.sourceContext);

            return Effect.succeed({
              source: "six03",
              status: "complete",
              terminal: true,
              cursor: { source: "six03", version: 1, phase: "complete" },
              pagesProcessed: 1,
              raw: six03Vehicles.length,
              processed: six03Vehicles.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: six03Vehicles,
              yards: [six03Yard],
              observedVins: six03Vehicles.map((v) => ({
                vin: v.vin,
                locationCode: v.locationCode,
              })),
              errors: [],
            });
          },
        },
      });

      expect(transientAttempts).toBe(3);
      expect(transientOutcome.status).toBe("published");
      expect(seenSourceContexts).toEqual([{ kernelUsage: recoveredEntries }]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("a URG chunk is reserved in the Kernel ledger first, and a lost reply leaves it there as spend", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const today = new Date().toISOString().slice(0, 10);

      yield* seedSourceCensusBaseline({
        source: "urgiis",
        runId: "previous-urgiis",
        publishedAt: Date.now() - 86_400_000,
        accepted: 500,
        sha256: "a".repeat(64),
        yards: [{ code: "dings", accepted: 500 }],
      });

      const run = (
        runId: string,
        reply: { readonly status: number; readonly message: string } | "paused",
        ledgerStore: {
          readonly load?: Effect.Effect<KernelUsageLedgerReadResult>;
          readonly reserve?: Effect.Effect<void, string>;
        } = {},
        kernelUsageEvents?: readonly KernelUsageEvent[],
      ) =>
        Effect.gen(function* () {
          const events: string[] = [];
          const contexts: unknown[] = [];
          const ledger = new Map<string, KernelUsageEvent>();
          const save = (row: KernelUsageEvent) => ledger.set(row.id, { ...row });

          const outcome = yield* runSourceDailyIngestion({
            source: "urgiis",
            day: today,
            runId,
            maxChunks: 1,
            kernelUsageStore: {
              load: () => ledgerStore.load ?? Effect.succeed({ status: "missing" as const }),
              reserve: (_source, _month, row) =>
                (ledgerStore.reserve ?? Effect.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      events.push("reserve");
                      save(row);
                    }),
                  ),
                ),
              merge: (_source, _month, rows) =>
                Effect.sync(() => {
                  events.push("merge");
                  rows.forEach(save);
                }),
            },
            runner: {
              runChunk: (request) => {
                events.push("chunk");
                contexts.push(request.sourceContext);

                return reply === "paused"
                  ? Effect.succeed({
                      source: "urgiis",
                      status: "paused",
                      terminal: false,
                      cursor: "next",
                      pagesProcessed: 1,
                      raw: 0,
                      processed: 0,
                      rejected: 0,
                      duplicateVehicles: 0,
                      vehicles: [],
                      yards: [],
                      observedVins: [],
                      errors: [],
                    } satisfies ChunkResponse)
                  : Effect.fail(
                      new ChunkRunnerError({
                        ...reply,
                        transient: true,
                        ...(kernelUsageEvents ? { kernelUsageEvents } : undefined),
                      }),
                    );
              },
            },
          });

          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM inventory.ingestion_source_day WHERE source = 'urgiis'`;
          const row = ledger.get(`kernel-yards:chunk:${runId}`);

          return {
            outcome,
            events,
            contexts,
            rows: ledger.size,
            billedMs: row ? (row.endedAt ?? 0) - row.startedAt : null,
          };
        });

      const arrived = yield* run("arrived", "paused");
      expect(arrived.events).toEqual(["reserve", "chunk", "merge"]);
      expect(arrived.billedMs).toBe(0);
      // The chunk must not mistake its own row for a lost one.
      expect(arrived.contexts).toEqual([{ kernelUsage: [] }]);

      const lost = yield* run("lost", { status: 503, message: "request failed" });
      expect(lost.events).toEqual(["reserve", "chunk", "merge"]);
      expect(lost.billedMs).toBeGreaterThan(0);

      // A failed URG chunk still counts toward the three that stop its yards, once.
      const failed = yield* run("failed", { status: 500, message: "request failed" }, {}, [
        { id: "browser", source: "urgiis", mode: "headful", startedAt: 1, endedAt: 2 },
      ]);

      expect(failed.billedMs).toBeGreaterThan(0);
      expect(failed.rows).toBe(1);

      const neverRan = yield* run("never-ran", {
        status: 503,
        message: "NoContainerInstanceError",
      });

      expect(neverRan.billedMs).toBe(0);

      // A ledger that cannot be used stops Kernel for the chunk, never the chunk:
      // most URG yards need no browser.
      const unsaved = yield* run("unsaved", "paused", { reserve: Effect.fail("R2 PUT 429") });
      expect(unsaved.events).toEqual(["chunk"]);
      expect(unsaved.contexts).toEqual([
        { kernelUsageError: expect.stringContaining("R2 PUT 429") },
      ]);
      expect(unsaved.outcome).toMatchObject({ ...arrived.outcome, runId: "unsaved" });

      const unread = yield* run("unread", "paused", {
        load: Effect.succeed({ status: "corrupt" as const, reason: "not JSON" }),
      });

      expect(unread.events).toEqual(["chunk"]);
      expect(unread.contexts).toEqual([{ kernelUsageError: expect.stringContaining("not JSON") }]);
      expect(unread.outcome).toMatchObject({ ...arrived.outcome, runId: "unread" });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("a failed U Pull R Parts chunk keeps its Kernel spend: its own browsers from an HTTP 500, or its reserved row when the reply is lost", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const today = new Date().toISOString().slice(0, 10);

      yield* seedSourceCensusBaseline({
        source: "upullrparts",
        runId: "previous-upullrparts",
        publishedAt: Date.now() - 86_400_000,
        accepted: 3_000,
        sha256: "a".repeat(64),
        yards: [{ code: "UPRRP-1", accepted: 3_000 }],
      });

      const run = (
        runId: string,
        reply: Effect.Effect<{ readonly status: number; readonly text: string }>,
        reserve: Effect.Effect<void, string> = Effect.void,
      ) =>
        Effect.gen(function* () {
          const ledger = new Map<string, KernelUsageEvent>();
          const reservedMs: number[] = [];
          let chunks = 0;
          const save = (row: KernelUsageEvent) => ledger.set(row.id, { ...row });

          const outcome = yield* runSourceDailyIngestion({
            source: "upullrparts",
            day: today,
            runId,
            maxChunks: 1,
            kernelUsageStore: {
              load: () => Effect.succeed({ status: "missing" as const }),
              reserve: (_source, _month, row) =>
                reserve.pipe(Effect.andThen(Effect.sync(() => void save(row)))),
              merge: (_source, _month, rows) => Effect.sync(() => rows.forEach(save)),
            },
            runner: containerChunkRunner(() =>
              Effect.suspend(() => {
                chunks += 1;
                const row = ledger.get(`kernel-chunk:upullrparts:${runId}`);

                if (row?.endedAt) reservedMs.push(row.endedAt - row.startedAt);

                return reply;
              }),
            ),
          });

          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM inventory.ingestion_source_day WHERE source = 'upullrparts'`;

          const billed = [...ledger.values()].filter(
            (row) => row.endedAt === null || row.endedAt > row.startedAt,
          );

          return { outcome, chunks, reservedMs, billed };
        });

      const startedAt = Date.now();

      const browser: KernelUsageEvent = {
        id: "browser-1",
        source: "upullrparts",
        mode: "headful",
        startedAt,
        endedAt: startedAt + 90_000,
      };

      const failed = yield* run(
        "failed",
        Effect.succeed({
          status: 500,
          text: JSON.stringify({ error: "getVehicles failed", kernelUsageEvents: [browser] }),
        }),
      );

      // Reserved for the whole chunk, then replaced by what it really opened.
      expect(failed.reservedMs).toEqual([240_000]);
      expect(failed.billed).toEqual([browser]);
      expect(failed.outcome).toMatchObject({
        error: 'Container returned HTTP 500: {"error":"getVehicles failed"}',
      });

      const lost = yield* run(
        "lost",
        Effect.sleep("20 millis").pipe(
          Effect.as({ status: 503, text: "Ingestion container Durable Object failed: Timeout" }),
        ),
      );

      expect(lost.billed).toMatchObject([
        { id: "kernel-chunk:upullrparts:lost", source: "upullrparts", mode: "headful" },
      ]);

      // Every search needs a browser, so nothing runs without a working ledger.
      const unsaved = yield* run(
        "unsaved",
        Effect.die("no chunk may run unmetered"),
        Effect.fail("R2 PUT 429"),
      );

      expect(unsaved.chunks).toBe(0);
      expect(unsaved.outcome).toMatchObject({
        status: "held",
        error: expect.stringContaining("storage unavailable"),
      });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("the crawler recognises the Worker's row for a lost chunk", () => {
  const { id } = KernelPendingChunk.begin("urgiis", "run", 1);

  const crawler = readFileSync(
    new URL("../../../../../../src/server/ingestion/kernel-usage-store.ts", import.meta.url),
    "utf8",
  );

  const urgPrefix = id.slice(0, -"run".length);
  expect(crawler).toContain(`"${urgPrefix}"`);
  // Only URG's lost chunks may stop its yards.
  expect(KernelPendingChunk.begin("upullrparts", "run", 1).id).not.toStartWith(urgPrefix);
});

test("pullapart, hollanderstores, and weberbrothers retry transient context load failures and hold without cold-refetching on persistent failure", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const today = new Date().toISOString().slice(0, 10);
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();

      const sourceConfigs = [
        {
          source: "pullapart" as const,
          yard: makeYard("pullapart", "1", "Pull-A-Part Atlanta"),
          count: 100,
          vinPrefix: "1PAPA000000",
          packedContext: "gzip:pullapart-test-context",
        },
        {
          source: "hollanderstores" as const,
          yard: makeYard("hollanderstores", "yard1", "Hollander Yard"),
          count: 100,
          vinPrefix: "2HOLL000000",
          packedContext: "gzip:hollander-test-context",
        },
        {
          source: "weberbrothers" as const,
          yard: makeYard("weberbrothers", "weber", "Weber Brothers"),
          count: 100,
          vinPrefix: "3WEBR000000",
          packedContext: null,
        },
      ];

      for (const cfg of sourceConfigs) {
        yield* seedSourceCensusBaseline({
          source: cfg.source,
          runId: `previous-${cfg.source}`,
          publishedAt: Date.now() - 86_400_000,
          accepted: cfg.count,
          sha256: "c".repeat(64),
          yards: [{ code: cfg.yard.code, accepted: cfg.count }],
        });

        const savedCheckpoint: ProgressCheckpoint = {
          version: 1,
          source: cfg.source,
          day: today,
          cursor: { source: cfg.source, step: 1 },
          pagesProcessed: 3,
          raw: 0,
          processed: 0,
          rejected: 0,
          reportedDuplicates: 0,
          yards: [],
          vehicles: [],
          observed: [],
        };

        const checkpoints = new Map<string, ProgressCheckpoint>([
          [`${today}:${cfg.source}`, savedCheckpoint],
        ]);

        const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
          load: (d, s) => readMapCheckpoint(checkpoints, d, s),
          save: (cp) =>
            Effect.sync(() => {
              checkpoints.set(`${cp.day}:${cp.source}`, cp);

              return true;
            }),
          clear: (d, s) =>
            Effect.sync(() => {
              checkpoints.delete(`${d}:${s}`);
            }),
        };

        // 1) Persistent context load failure -> bounded retries, HELD (storage unavailable),
        // checkpoint preserved, 0 chunk calls (no cold refetch), failedAttempts stays 0.
        let persistentAttempts = 0;
        let persistentChunkCalls = 0;
        const persistentSleeps: number[] = [];

        const heldOutcome = yield* runSourceDailyIngestion({
          source: cfg.source,
          day: today,
          runId: `${cfg.source}-persistent-context-fail`,
          progressStore,
          partIoBackoffMs: [15, 30],
          sleep: (ms) =>
            Effect.sync(() => {
              persistentSleeps.push(ms);
            }),
          ...(cfg.source === "weberbrothers"
            ? {
                weberbrothersDetailCacheStore: {
                  load: () => {
                    persistentAttempts += 1;

                    return Effect.succeed({
                      status: "read_error" as const,
                      message: "R2 GET 503 on weberbrothers detail cache",
                    });
                  },
                  merge: () => Effect.void,
                },
              }
            : {
                loadSourceContext: () =>
                  Effect.suspend(() => {
                    persistentAttempts += 1;

                    return Effect.fail(new Error(`Postgres timeout loading ${cfg.source} context`));
                  }),
              }),
          runner: {
            runChunk: () => {
              persistentChunkCalls += 1;

              return Effect.die(`must not cold-refetch ${cfg.source} on context load failure`);
            },
          },
        });

        expect(persistentAttempts).toBe(3);
        expect(persistentSleeps).toEqual([15, 30]);
        expect(persistentChunkCalls).toBe(0);
        expect(heldOutcome).toMatchObject({
          status: "held",
          error: expect.stringContaining("storage unavailable 1/6"),
        });
        expect(checkpoints.has(`${today}:${cfg.source}`)).toBe(true);

        const dayRowAfterHold = (yield* listSourceDays(today)).find((d) => d.source === cfg.source);
        expect(dayRowAfterHold?.validationRejected).toBe(false);
        expect(dayRowAfterHold?.failedAttempts).toBe(0);

        // Advance past the 60s storage-unavailable cooldown before the recovery pass.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 120000,
              last_completed_at = last_completed_at - 120000
          WHERE source = ${cfg.source} AND day = ${today}::date`;

        // 2) Transient failure (fails twice then succeeds) -> retries and passes loaded context.
        let transientAttempts = 0;
        const transientSleeps: number[] = [];
        const seenContexts: unknown[] = [];

        const weberEntries = {
          "1001": {
            expiresAt: Date.now() + 86_400_000,
            record: { id: "1001" },
          },
        };

        const recoveredOutcome = yield* runSourceDailyIngestion({
          source: cfg.source,
          day: today,
          runId: `${cfg.source}-transient-context-recover`,
          progressStore,
          partIoBackoffMs: [10, 25],
          sleep: (ms) =>
            Effect.sync(() => {
              transientSleeps.push(ms);
            }),
          ...(cfg.source === "weberbrothers"
            ? {
                weberbrothersDetailCacheStore: {
                  load: () => {
                    transientAttempts += 1;

                    if (transientAttempts < 3) {
                      return Effect.succeed({
                        status: "read_error" as const,
                        message: "transient R2 error",
                      });
                    }

                    return Effect.succeed({
                      status: "found" as const,
                      entries: weberEntries,
                    });
                  },
                  merge: () => Effect.void,
                },
              }
            : {
                loadSourceContext: () =>
                  Effect.suspend(() => {
                    transientAttempts += 1;

                    if (transientAttempts < 3) {
                      return Effect.fail(new Error(`transient Postgres failure for ${cfg.source}`));
                    }

                    return Effect.succeed(cfg.packedContext);
                  }),
              }),
          runner: {
            runChunk: (req) => {
              seenContexts.push(req.sourceContext);

              return Effect.succeed({
                source: cfg.source,
                status: "paused",
                terminal: false,
                cursor: { source: cfg.source, step: 2 },
                pagesProcessed: 1,
                raw: 1,
                processed: 1,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [
                  {
                    ...makeVehicle(cfg.source, cfg.yard.code, 1, arrivalIso),
                    vin: `${cfg.vinPrefix}000001`,
                  },
                ],
                yards: [cfg.yard],
                observedVins: [{ vin: `${cfg.vinPrefix}000001`, locationCode: cfg.yard.code }],
                errors: [],
                retryAfterMs: 60_000,
              });
            },
          },
        });

        expect(transientAttempts).toBe(3);
        expect(transientSleeps).toEqual([10, 25]);
        expect(recoveredOutcome.status).toBe("held");

        if (recoveredOutcome.status === "held") {
          expect(recoveredOutcome.error).not.toContain("storage unavailable");
        }

        expect(seenContexts).toHaveLength(1);

        if (cfg.source === "weberbrothers") {
          expect(seenContexts[0]).toEqual({ data: expect.stringMatching(/^gzip:/u) });
        } else {
          expect(seenContexts[0]).toEqual({ data: cfg.packedContext });
        }

        // 3) For weberbrothers, also verify corrupt R2 detail cache holds without cold-refetching.
        if (cfg.source === "weberbrothers") {
          yield* sql`UPDATE inventory.ingestion_source_day
            SET last_started_at = last_started_at - 120000,
                last_completed_at = last_completed_at - 120000
            WHERE source = 'weberbrothers' AND day = ${today}::date`;

          let corruptChunkCalls = 0;

          const corruptWeberOutcome = yield* runSourceDailyIngestion({
            source: "weberbrothers",
            day: today,
            runId: "weberbrothers-corrupt-cache-hold",
            progressStore,
            partIoBackoffMs: [5, 10],
            sleep: () => Effect.void,
            weberbrothersDetailCacheStore: {
              load: () =>
                Effect.succeed({
                  status: "corrupt" as const,
                  reason: "Failed to gunzip or parse JSON in Weber Brothers detail cache",
                }),
              merge: () => Effect.void,
            },
            runner: {
              runChunk: () => {
                corruptChunkCalls += 1;

                return Effect.die("must not cold-refetch weberbrothers on corrupt detail cache");
              },
            },
          });

          expect(corruptChunkCalls).toBe(0);
          expect(corruptWeberOutcome).toMatchObject({
            status: "held",
            error: expect.stringContaining("storage unavailable"),
          });
          expect(checkpoints.has(`${today}:weberbrothers`)).toBe(true);
        }
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("forgives an expired-lifetime failure on a resumed checkpoint at most once per source per day, clears stale R2 state, and lets the next pass restart clean", async () => {
  const today = "2026-12-27" as const;
  const pass1At = Date.parse("2026-12-27T07:40:55Z");
  const pass2At = pass1At + 20_000;
  const pass3At = pass2At + 3 * 60 * 60 * 1000;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const yard = makeYard("spartan", "spartan", "Spartan Autoworks");

      yield* seedSourceCensusBaseline({
        source: "spartan",
        runId: "spartan-prior",
        publishedAt: Date.parse("2026-12-26T06:00:00Z"),
        accepted: 350,
        sha256: "a".repeat(64),
        yards: [{ code: yard.code, accepted: 350 }],
      });

      const oldPartKey = `progress/v2/${today}/spartan/parts/old-run-0-aaaaaaaaaaaaaaaa.json`;

      const prevTerminalStatePath =
        "terminal-checkpoint-state/v1/spartan/prev-run/00000000-0000.json.gz";

      const oldStatePath = "checkpoint-state/v1/spartan/old-run/00000000-0001.json.gz";

      const checkpoints = new Map<string, ProgressCheckpoint>();

      const parts = new Map<string, readonly CensusVehicle[]>([
        [oldPartKey, [makeVehicle("spartan", yard.code, 1, "2026-12-27T04:38:54Z")]],
      ]);

      const states = new Map<string, string>([
        [prevTerminalStatePath, "gzip:prev-terminal"],
        [oldStatePath, "gzip:old-ephemeral"],
      ]);

      checkpoints.set(`${today}:spartan`, {
        version: 2,
        source: "spartan",
        day: today,
        crawlStartedAt: Date.parse("2026-12-27T04:38:54Z"),
        cursor: {
          source: "spartan",
          phase: "opening",
          startedAt: Date.parse("2026-12-27T04:38:54Z"),
        },
        checkpointStatePath: oldStatePath,
        previousTerminalStatePath: prevTerminalStatePath,
        pagesProcessed: 2,
        raw: 1,
        processed: 1,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [yard],
        vehicles: [],
        observed: [],
        streamedParts: [{ key: oldPartKey, ordinal: 0, vehicleCount: 1, sha256: "a".repeat(64) }],
        vinYards: [{ locationCode: yard.code, vins: ["1AERO000000000001"] }],
      });

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s, opts) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);

            for (const key of opts?.extraPartKeys ?? []) parts.delete(key);
          }),
        writePart: (key, vehicles) =>
          Effect.sync(() => {
            parts.set(key, vehicles);
          }),
        readPart: (key) =>
          Effect.sync(() => {
            const found = parts.get(key);

            return found
              ? { status: "found" as const, vehicles: found }
              : { status: "missing" as const };
          }),
        deleteParts: (keys) =>
          Effect.sync(() => {
            for (const key of keys) parts.delete(key);
          }),
      };

      const checkpointStateStore: import("./census-driver.ts").CheckpointStateStore = {
        load: (path) =>
          Effect.sync(() => {
            const packed = states.get(path);

            return packed ? { status: "found" as const, packed } : { status: "missing" as const };
          }),
        save: (path, packed) =>
          Effect.sync(() => {
            states.set(path, packed);
          }),
        delete: (paths) =>
          Effect.sync(() => {
            for (const path of paths) states.delete(path);
          }),
      };

      let now = pass1At;
      const clock = spyOn(Date, "now").mockImplementation(() => now);

      try {
        // Pass 1: resumed checkpoint hits spartan census lifetime error -> forgiven once.
        const pass1 = yield* runSourceDailyIngestion({
          source: "spartan",
          day: today,
          runId: "spartan-expired-1",
          progressStore,
          checkpointStateStore,
          runner: containerChunkRunner(() =>
            Effect.succeed({
              status: 500,
              text: JSON.stringify({
                error: "Two-hour source census expired; restart both complete passes",
              }),
            }),
          ),
        });

        expect(pass1.status).toBe("held");

        if (pass1.status === "held") {
          expect(isCheckpointResumeError(pass1.error)).toBe(true);
        }

        expect(checkpoints.has(`${today}:spartan`)).toBe(false);
        expect(parts.has(oldPartKey)).toBe(false);
        expect(states.has(oldStatePath)).toBe(false);
        expect(states.has(prevTerminalStatePath)).toBe(true);

        const afterPass1 = yield* sql<{ failed_attempts: number }>`
          SELECT failed_attempts FROM inventory.ingestion_source_day
          WHERE source = 'spartan' AND day = ${today}::date`;

        expect(afterPass1).toEqual([{ failed_attempts: 0 }]);

        // Pass 2 (20s later): starts clean from scratch (cursor=undefined), pauses with a fresh checkpoint.
        now = pass2At;
        const seenPass2Cursors: unknown[] = [];

        const pass2 = yield* runSourceDailyIngestion({
          source: "spartan",
          day: today,
          runId: "spartan-fresh-2",
          deadlineMs: pass2At,
          progressStore,
          checkpointStateStore,
          runner: {
            runChunk: (req) => {
              seenPass2Cursors.push(req.cursor);

              return Effect.succeed({
                source: "spartan",
                status: "paused",
                terminal: false,
                cursor: { source: "spartan", phase: "opening", startedAt: pass2At },
                pagesProcessed: 1,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              });
            },
          },
        });

        expect(seenPass2Cursors).toEqual([undefined]);
        expect(pass2).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
        expect(checkpoints.has(`${today}:spartan`)).toBe(true);

        // Pass 3 (later same UTC day): resumes Pass 2's checkpoint and hits expired lifetime AGAIN -> NOT forgiven.
        now = pass3At;

        const pass3 = yield* runSourceDailyIngestion({
          source: "spartan",
          day: today,
          runId: "spartan-expired-3",
          progressStore,
          checkpointStateStore,
          runner: containerChunkRunner(() =>
            Effect.succeed({
              status: 500,
              text: JSON.stringify({
                error: "Two-hour source census expired; restart both complete passes",
              }),
            }),
          ),
        });

        expect(pass3.status).toBe("held");

        if (pass3.status === "held") {
          expect(isCheckpointResumeError(pass3.error)).toBe(false);
          expect(pass3.error).toContain("Two-hour source census expired");
        }

        const afterPass3 = yield* sql<{ failed_attempts: number }>`
          SELECT failed_attempts FROM inventory.ingestion_source_day
          WHERE source = 'spartan' AND day = ${today}::date`;

        expect(afterPass3).toEqual([{ failed_attempts: 1 }]);
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("forgives a chunk.status=failed expired-deadline checkpoint once (e.g. urgiis) and lets the next pass start clean", async () => {
  const today = "2026-12-27" as const;
  const pass1At = Date.parse("2026-12-27T08:00:00Z");
  const pass2At = pass1At + 20_000;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const yard = makeYard("urgiis", "higgins", "Higgins Auto");

      yield* seedSourceCensusBaseline({
        source: "urgiis",
        runId: "urgiis-prior",
        publishedAt: Date.parse("2026-12-26T06:00:00Z"),
        accepted: 50,
        sha256: "b".repeat(64),
        yards: [{ code: yard.code, accepted: 50 }],
      });

      const checkpoints = new Map<string, ProgressCheckpoint>();

      checkpoints.set(`${today}:urgiis`, {
        version: 1,
        source: "urgiis",
        day: today,
        cursor: { source: "urgiis", phase: "crawling", startedAt: pass1At - 24 * 60 * 60 * 1000 },
        pagesProcessed: 5,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      let now = pass1At;
      const clock = spyOn(Date, "now").mockImplementation(() => now);

      try {
        const pass1 = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "urgiis-expired-failed-chunk",
          progressStore,
          runner: {
            runChunk: () =>
              Effect.succeed({
                source: "urgiis",
                status: "failed",
                terminal: false,
                cursor: { source: "urgiis", phase: "crawling" },
                pagesProcessed: 0,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [
                  "URG IIS census has less than one chunk left before its one-day deadline; restart with fresh evidence. Prior inventory is preserved.",
                ],
              }),
          },
        });

        expect(pass1.status).toBe("held");

        if (pass1.status === "held") {
          expect(isCheckpointResumeError(pass1.error)).toBe(true);
        }

        expect(checkpoints.has(`${today}:urgiis`)).toBe(false);

        const afterPass1 = yield* sql<{ failed_attempts: number }>`
          SELECT failed_attempts FROM inventory.ingestion_source_day
          WHERE source = 'urgiis' AND day = ${today}::date`;

        expect(afterPass1).toEqual([{ failed_attempts: 0 }]);

        // Next pass starts clean from cursor=undefined.
        now = pass2At;
        const seenCursors: unknown[] = [];

        const pass2 = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "urgiis-fresh-2",
          deadlineMs: pass2At,
          progressStore,
          runner: {
            runChunk: (req) => {
              seenCursors.push(req.cursor);

              return Effect.succeed({
                source: "urgiis",
                status: "paused",
                terminal: false,
                cursor: { source: "urgiis", phase: "crawling", startedAt: pass2At },
                pagesProcessed: 1,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              });
            },
          },
        });

        expect(seenCursors).toEqual([undefined]);
        expect(pass2).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("does not forgive non-lifetime errors or expired-lifetime errors when no checkpoint was resumed", async () => {
  const today = "2026-12-27" as const;
  const nowMs = Date.parse("2026-12-27T09:00:00Z");

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const centralYard = makeYard("central", "central", "Central Auto");
      const spartanYard = makeYard("spartan", "spartan", "Spartan Autoworks");

      yield* seedSourceCensusBaseline({
        source: "central",
        runId: "central-prior",
        publishedAt: Date.parse("2026-12-26T06:00:00Z"),
        accepted: 200,
        sha256: "c".repeat(64),
        yards: [{ code: centralYard.code, accepted: 200 }],
      });
      yield* seedSourceCensusBaseline({
        source: "spartan",
        runId: "spartan-prior",
        publishedAt: Date.parse("2026-12-26T06:00:00Z"),
        accepted: 350,
        sha256: "d".repeat(64),
        yards: [{ code: spartanYard.code, accepted: 350 }],
      });

      const checkpoints = new Map<string, ProgressCheckpoint>();

      checkpoints.set(`${today}:central`, {
        version: 1,
        source: "central",
        day: today,
        cursor: { source: "central", phase: "models" },
        pagesProcessed: 4,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const clock = spyOn(Date, "now").mockReturnValue(nowMs);

      try {
        // 1. Capacity/budget error on a resumed checkpoint -> NOT forgiven.
        const capacityFail = yield* runSourceDailyIngestion({
          source: "central",
          day: today,
          runId: "central-capacity-fail",
          progressStore,
          runner: containerChunkRunner(() =>
            Effect.succeed({
              status: 500,
              text: JSON.stringify({
                error: "1600 native GET limit reached; preserve prior inventory",
              }),
            }),
          ),
        });

        expect(capacityFail.status).toBe("held");

        if (capacityFail.status === "held") {
          expect(isCheckpointResumeError(capacityFail.error)).toBe(false);
        }

        // 2. Expired-lifetime error with NO resumed checkpoint -> NOT forgiven.
        const coldExpiredFail = yield* runSourceDailyIngestion({
          source: "spartan",
          day: today,
          runId: "spartan-cold-expired-fail",
          progressStore,
          runner: containerChunkRunner(() =>
            Effect.succeed({
              status: 500,
              text: JSON.stringify({
                error: "Two-hour source census expired; restart both complete passes",
              }),
            }),
          ),
        });

        expect(coldExpiredFail.status).toBe("held");

        if (coldExpiredFail.status === "held") {
          expect(isCheckpointResumeError(coldExpiredFail.error)).toBe(false);
        }

        const rows = yield* sql<{ source: string; failed_attempts: number }>`
          SELECT source, failed_attempts FROM inventory.ingestion_source_day
          WHERE source IN ('central', 'spartan') AND day = ${today}::date
          ORDER BY source`;

        expect(rows).toEqual([
          { source: "central", failed_attempts: 1 },
          { source: "spartan", failed_attempts: 1 },
        ]);
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("internal failures (chunk deadline, container 502/503, HTTP worker transport, R2, DB) preserve checkpoints, resume in minutes, never increment failed_attempts, and never fire alerts", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const checkpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();
      const terminalFailures: TerminalSourceFailure[] = [];

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const yard = makeYard("aero", "chicago", "Chicago Yard");
      const nowIso = new Date().toISOString();

      // Pre-seed 2 prior external failures so any misclassified internal error would fire the 3rd-failure alert.
      const nowMs = Date.now();
      yield* sql`INSERT INTO inventory.ingestion_source_day(
          source, day, attempts, failed_attempts, published, validation_rejected,
          last_started_at, last_completed_at, last_run_id, last_error
        )
        VALUES(
          'aero', ${day}::date, 2, 2, false, false,
          ${nowMs - RETRY_DELAY_MS - 60_000}, ${nowMs - RETRY_DELAY_MS - 1_000},
          'prior-ext-2', 'Upstream HTML parse error'
        )`;

      // Pass 1: chunk 1 advances cursor, chunk 2 hits wrapped connector chunk deadline -> preserves checkpoint, failedAttempts stays 2, 2m retry.
      let calls = 0;

      const chunkDeadlineOutcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "int-chunk-deadline",
        progressStore,
        onTerminalFailure: (f) =>
          Effect.sync(() => {
            terminalFailures.push(f);
          }),
        runner: containerChunkRunner(() => {
          calls += 1;

          if (calls === 1) {
            return Effect.succeed({
              status: 200,
              text: JSON.stringify({
                source: "aero",
                status: "paused",
                terminal: false,
                cursor: { page: 2 },
                pagesProcessed: 1,
                raw: 1,
                processed: 1,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [makeVehicle("aero", yard.code, 1, nowIso)],
                yards: [yard],
                observedVins: [],
                errors: [],
              }),
            });
          }

          return Effect.succeed({
            status: 500,
            text: JSON.stringify({
              error: "Three-minute chunk deadline exceeded; retain the prior checkpoint",
            }),
          });
        }),
      });

      expect(chunkDeadlineOutcome.status).toBe("held");
      expect(checkpoints.get(`${day}:aero`)?.vehicles).toHaveLength(1);
      expect(terminalFailures).toEqual([]);

      const [afterDeadline] = yield* listSourceDays(day);
      expect(afterDeadline?.failedAttempts).toBe(2);
      expect(
        dueSources({
          days: afterDeadline ? [afterDeadline] : [],
          enabledSources: ["aero"],
          pausedSources: new Set(),
          nowMs: (afterDeadline?.lastCompletedAt ?? nowMs) + INTERNAL_RETRY_DELAY_MS,
        }),
      ).toEqual(["aero"]);

      // Pass 2 (after 2m): hits HTTP worker 502 -> still preserves checkpoint, failedAttempts stays 2, no alert.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${INTERNAL_RETRY_DELAY_MS + 1_000},
            last_completed_at = last_completed_at - ${INTERNAL_RETRY_DELAY_MS + 1_000}
        WHERE source = 'aero' AND day = ${day}::date`;

      const worker502Outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "int-http-502",
        progressStore,
        onTerminalFailure: (f) =>
          Effect.sync(() => {
            terminalFailures.push(f);
          }),
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 502,
            runnerLabel: "HTTP worker" as const,
            text: "Bad Gateway",
          }),
        ),
      });

      expect(worker502Outcome.status).toBe("held");
      expect(checkpoints.get(`${day}:aero`)?.vehicles).toHaveLength(1);
      expect(terminalFailures).toEqual([]);

      const [after502] = yield* listSourceDays(day);
      expect(after502?.failedAttempts).toBe(2);

      // Pass 3 (after 5m progressive backoff for 2nd consecutive internal retry): hits upstream 429
      // wrapped inside HTTP worker HTTP 500 JSON -> classified as EXTERNAL refusal: increments
      // failedAttempts to 3, fires alert ONCE, waits >= 4h (longer than 2h), and STILL allows a 4th attempt!
      expect(
        dueSources({
          days: after502 ? [after502] : [],
          enabledSources: ["aero"],
          pausedSources: new Set(),
          nowMs: (after502?.lastCompletedAt ?? nowMs) + INTERNAL_RETRY_DELAY_MS,
        }),
      ).toEqual([]);
      expect(
        dueSources({
          days: after502 ? [after502] : [],
          enabledSources: ["aero"],
          pausedSources: new Set(),
          nowMs: (after502?.lastCompletedAt ?? nowMs) + INTERNAL_RETRY_BACKOFF_MS[1],
        }),
      ).toEqual(["aero"]);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${INTERNAL_RETRY_BACKOFF_MS[1] + 1_000},
            last_completed_at = last_completed_at - ${INTERNAL_RETRY_BACKOFF_MS[1] + 1_000}
        WHERE source = 'aero' AND day = ${day}::date`;

      const external429 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "ext-wrapped-429",
        progressStore,
        onTerminalFailure: (f) =>
          Effect.sync(() => {
            terminalFailures.push(f);
          }),
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 500,
            runnerLabel: "HTTP worker" as const,
            placement: "remote-IAD",
            text: JSON.stringify({ error: "HTTP 429 Too Many Requests from upstream yard" }),
          }),
        ),
      });

      expect(external429.status).toBe("held");
      expect(terminalFailures).toHaveLength(1);
      expect(terminalFailures[0]?.failedAttempts).toBe(EXTERNAL_FAILURE_ALERT_THRESHOLD);

      const [after429] = yield* listSourceDays(day);
      expect(after429?.failedAttempts).toBe(3);

      // Still blocked at 2h (external refusal at 3rd failure waits 12h).
      expect(
        dueSources({
          days: after429 ? [after429] : [],
          enabledSources: ["aero"],
          pausedSources: new Set(),
          nowMs: (after429?.lastCompletedAt ?? nowMs) + RETRY_DELAY_MS,
        }),
      ).toEqual([]);
      expect(
        dueSources({
          days: after429 ? [after429] : [],
          enabledSources: ["aero"],
          pausedSources: new Set(),
          nowMs: (after429?.lastCompletedAt ?? nowMs) + 12 * 60 * 60_000,
        }),
      ).toEqual(["aero"]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("deterministic chunk rejections and non-transient runner errors never loop even if error text matches internal keywords, and hard deadline abort alerts at 3rd failure", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();

      for (const source of ["army", "budget"] as const) {
        yield* seedSourceCensusBaseline({
          source,
          runId: `baseline-${source}`,
          publishedAt: nowMs - 86_400_000,
          accepted: 10,
          sha256: "b".repeat(64),
          yards: [{ code: `${source.toUpperCase()}1`, accepted: 10 }],
        });
      }

      // 1. Deterministic chunk failure whose error text mentions "chunk deadline" still rejects cleanly.
      const detAlerts: TerminalSourceFailure[] = [];

      const detOutcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "det-internal-words",
        onTerminalFailure: (f) =>
          Effect.sync(() => {
            detAlerts.push(f);
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "aero",
              status: "failed",
              failureKind: "deterministic",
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
              errors: ["Deterministic contract violation mentioning chunk deadline and SqlError"],
            }),
        },
      });

      expect(detOutcome.status).toBe("rejected");
      expect(detAlerts).toHaveLength(1);
      expect(detAlerts[0]?.status).toBe("rejected");
      const aeroRow = (yield* listSourceDays(day)).find((r) => r.source === "aero");
      expect(aeroRow?.validationRejected).toBe(true);
      expect(
        dueSources({
          days: aeroRow ? [aeroRow] : [],
          enabledSources: ["aero"],
          pausedSources: new Set(),
          nowMs: Date.now() + 24 * 60 * 60_000,
        }),
      ).toEqual([]);

      // 2. Non-transient HTTP 400 runner failure mentioning "chunk deadline" rejects immediately.
      const nonTransientAlerts: TerminalSourceFailure[] = [];

      const nonTransientOutcome = yield* runSourceDailyIngestion({
        source: "army",
        day,
        runId: "non-transient-400",
        onTerminalFailure: (f) =>
          Effect.sync(() => {
            nonTransientAlerts.push(f);
          }),
        runner: containerChunkRunner(() =>
          Effect.succeed({
            status: 400,
            text: JSON.stringify({ error: "Invalid request mentioning chunk deadline" }),
          }),
        ),
      });

      expect(nonTransientOutcome.status).toBe("rejected");
      expect(nonTransientAlerts).toHaveLength(1);
      const armyRow = (yield* listSourceDays(day)).find((r) => r.source === "army");
      expect(armyRow?.validationRejected).toBe(true);

      // 3. Hard deadline abort (without intact checkpoint) on the 3rd external failure
      //    counts as external (2h wait) and fires onTerminalFailure via the shared alert helper!
      yield* sql`INSERT INTO inventory.ingestion_source_day(
          source, day, attempts, failed_attempts, published, validation_rejected,
          last_started_at, last_completed_at, last_run_id, last_error
        )
        VALUES(
          'budget', ${day}::date, 2, 2, false, false,
          ${nowMs - RETRY_DELAY_MS - 10_000}, ${nowMs - RETRY_DELAY_MS - 5_000},
          'budget-prior-2', 'Upstream HTTP 502'
        )`;

      const hardAlerts: TerminalSourceFailure[] = [];

      const hardOutcome = yield* runSourceDailyIngestion({
        source: "budget",
        day,
        runId: "budget-hard-abort-3",
        deadlineMs: Date.now() + 40,
        hardDeadlineMs: Date.now() + 50,
        onTerminalFailure: (f) =>
          Effect.sync(() => {
            hardAlerts.push(f);
          }),
        runner: {
          runChunk: () => Effect.never,
        },
      });

      expect(hardOutcome).toMatchObject({
        status: "held",
        error: expect.stringContaining("Pass hard deadline reached"),
      });
      expect(hardAlerts).toHaveLength(1);
      expect(hardAlerts[0]?.failedAttempts).toBe(EXTERNAL_FAILURE_ALERT_THRESHOLD);
      const budgetRow = (yield* listSourceDays(day)).find((r) => r.source === "budget");
      expect(budgetRow?.failedAttempts).toBe(3);
      expect(
        dueSources({
          days: budgetRow ? [budgetRow] : [],
          enabledSources: ["budget"],
          pausedSources: new Set(),
          nowMs: (budgetRow?.lastCompletedAt ?? Date.now()) + INTERNAL_RETRY_DELAY_MS,
        }),
      ).toEqual([]);
      expect(
        dueSources({
          days: budgetRow ? [budgetRow] : [],
          enabledSources: ["budget"],
          pausedSources: new Set(),
          nowMs: (budgetRow?.lastCompletedAt ?? Date.now()) + RETRY_DELAY_MS,
        }),
      ).toEqual(["budget"]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("repeated zero-progress internal chunk deadline failures back off 2m -> 5m -> 15m -> 30m, then escalate to 2h and alert at 3rd escalated failure", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();
      const alerts: TerminalSourceFailure[] = [];

      const hungDeadlineRunner = containerChunkRunner(() =>
        Effect.succeed({
          status: 500,
          text: JSON.stringify({
            error: "Three-minute chunk deadline exceeded; no advanced checkpoint returned",
          }),
        }),
      );

      // First 4 zero-progress attempts back off progressively (2m -> 5m -> 15m -> 30m) with 0 failedAttempts.
      for (let retry = 1; retry <= MAX_CONSECUTIVE_INTERNAL_RETRIES; retry += 1) {
        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: `hung-int-${retry}`,
          runner: hungDeadlineRunner,
          onTerminalFailure: (f) =>
            Effect.sync(() => {
              alerts.push(f);
            }),
        });

        expect(outcome.status).toBe("held");
        const [row] = yield* listSourceDays(day);
        expect(row?.failedAttempts).toBe(0);
        expect(alerts).toEqual([]);

        const expectedDelay = INTERNAL_RETRY_BACKOFF_MS[retry - 1] ?? INTERNAL_RETRY_DELAY_MS;
        expect(
          dueSources({
            days: row ? [row] : [],
            enabledSources: ["aero"],
            pausedSources: new Set(),
            nowMs: (row?.lastCompletedAt ?? nowMs) + expectedDelay - 1_000,
          }),
        ).toEqual([]);
        expect(
          dueSources({
            days: row ? [row] : [],
            enabledSources: ["aero"],
            pausedSources: new Set(),
            nowMs: (row?.lastCompletedAt ?? nowMs) + expectedDelay,
          }),
        ).toEqual(["aero"]);

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - ${expectedDelay + 1_000},
              last_completed_at = last_completed_at - ${expectedDelay + 1_000}
          WHERE source = 'aero' AND day = ${day}::date`;
      }

      // Next 3 zero-progress attempts escalate to 2h spacing, increment failedAttempts 1..3, and alert ONCE at 3.
      for (let escalated = 1; escalated <= EXTERNAL_FAILURE_ALERT_THRESHOLD; escalated += 1) {
        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: `hung-esc-${escalated}`,
          runner: hungDeadlineRunner,
          onTerminalFailure: (f) =>
            Effect.sync(() => {
              alerts.push(f);
            }),
        });

        expect(outcome).toMatchObject({
          status: "held",
          error: expect.stringContaining("Internal retry cap"),
        });
        const [row] = yield* listSourceDays(day);
        expect(row?.failedAttempts).toBe(escalated);
        expect(alerts).toHaveLength(escalated === EXTERNAL_FAILURE_ALERT_THRESHOLD ? 1 : 0);

        expect(
          dueSources({
            days: row ? [row] : [],
            enabledSources: ["aero"],
            pausedSources: new Set(),
            nowMs: (row?.lastCompletedAt ?? nowMs) + 30 * 60_000,
          }),
        ).toEqual([]);
        expect(
          dueSources({
            days: row ? [row] : [],
            enabledSources: ["aero"],
            pausedSources: new Set(),
            nowMs: (row?.lastCompletedAt ?? nowMs) + RETRY_DELAY_MS,
          }),
        ).toEqual(["aero"]);

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - ${RETRY_DELAY_MS + 1_000},
              last_completed_at = last_completed_at - ${RETRY_DELAY_MS + 1_000}
          WHERE source = 'aero' AND day = ${day}::date`;
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("persistent chunk-1 container-unavailable never oscillates back to 1/6 across 25 attempts and escalates to 2h with one alert", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const alerts: TerminalSourceFailure[] = [];

      const unavailableRunner = containerChunkRunner(() =>
        Effect.succeed({
          status: 503,
          text: "NoContainerInstanceError: No container instance available",
        }),
      );

      for (let attempt = 1; attempt <= 25; attempt += 1) {
        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: `container-unavail-${attempt}`,
          runner: unavailableRunner,
          onTerminalFailure: (f) =>
            Effect.sync(() => {
              alerts.push(f);
            }),
        });

        expect(outcome.status).toBe("held");
        const [row] = yield* listSourceDays(day);
        expect(row).toBeDefined();

        if (!row) throw new Error("Expected aero day row");

        const delayMs = retryDelayMsForDay(row);

        if (attempt <= MAX_CONTAINER_UNAVAILABLE_DEFERRALS) {
          expect(row.lastError).toBe(formatContainerUnavailableCooldownError(attempt));
          expect(delayMs).toBe(CONTAINER_UNAVAILABLE_COOLDOWN_MS);
          expect(row.failedAttempts).toBe(0);
          expect(alerts).toHaveLength(0);
        } else if (
          attempt <=
          MAX_CONTAINER_UNAVAILABLE_DEFERRALS + MAX_CONSECUTIVE_INTERNAL_RETRIES
        ) {
          const retryNum = attempt - MAX_CONTAINER_UNAVAILABLE_DEFERRALS;
          expect(row.lastError).toContain(
            `[internal retry ${retryNum}/${MAX_CONSECUTIVE_INTERNAL_RETRIES}]`,
          );
          expect(row.lastError).not.toContain("container unavailable 1/");
          expect(delayMs).toBe(internalRetryDelayMs(retryNum));
          expect(row.failedAttempts).toBe(0);
          expect(alerts).toHaveLength(0);
        } else {
          const escalatedCount =
            attempt - MAX_CONTAINER_UNAVAILABLE_DEFERRALS - MAX_CONSECUTIVE_INTERNAL_RETRIES;

          expect(row.lastError).toContain("Internal retry cap");
          expect(row.lastError).not.toContain("container unavailable 1/");
          expect(delayMs).toBe(RETRY_DELAY_MS);
          expect(row.failedAttempts).toBe(escalatedCount);
          expect(alerts).toHaveLength(escalatedCount >= EXTERNAL_FAILURE_ALERT_THRESHOLD ? 1 : 0);
        }

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - ${delayMs + 1_000},
              last_completed_at = last_completed_at - ${delayMs + 1_000}
          WHERE source = 'aero' AND day = ${day}::date`;
      }

      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.failedAttempts).toBe(EXTERNAL_FAILURE_ALERT_THRESHOLD);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("persistent R2 part write failure escalates cleanly across 25 attempts without oscillating to 1/6 and demotes stuck stale large source behind untouched stale large source", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const nowMs = Date.now();
      const alerts: TerminalSourceFailure[] = [];
      const yard = makeYard("pyp", "PYP1", "Pick Your Part");
      const listedAt = new Date(nowMs).toISOString();

      yield* seedSourceCensusBaseline({
        source: "pyp",
        runId: "baseline-pyp",
        publishedAt: nowMs - 86_400_000,
        accepted: 10,
        sha256: "f".repeat(64),
        yards: [{ code: yard.code, accepted: 10 }],
      });

      const cars = Array.from({ length: 10 }, (_, i) =>
        makeVehicle("pyp", yard.code, i + 1, listedAt),
      );

      const checkpoints = new Map<string, ProgressCheckpoint>();

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
        writePart: () => Effect.fail(new Error("R2 write outage")),
        readPart: () => Effect.succeed({ status: "missing" as const }),
        deleteParts: () => Effect.void,
      };

      const lastPublishedAt = new Map<
        import("@junkyard-index/inventory/source").IngestionSource,
        number
      >([
        ["pyp", nowMs - 96 * 60 * 60_000],
        ["calton", nowMs - 72 * 60 * 60_000],
      ]);

      const largeSources = new Set<import("@junkyard-index/inventory/source").IngestionSource>([
        "pyp",
        "calton",
      ]);

      for (let attempt = 1; attempt <= 25; attempt += 1) {
        const outcome = yield* runSourceDailyIngestion({
          source: "pyp",
          day,
          runId: `r2-write-fail-${attempt}`,
          progressStore,
          partIoBackoffMs: [0],
          sleep: () => Effect.void,
          onTerminalFailure: (f) =>
            Effect.sync(() => {
              alerts.push(f);
            }),
          runner: {
            runChunk: () =>
              Effect.succeed({
                source: "pyp",
                status: "complete",
                terminal: true,
                cursor: { page: 1 },
                pagesProcessed: 1,
                raw: cars.length,
                processed: cars.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: cars,
                yards: [yard],
                observedVins: cars.map((v) => ({ vin: v.vin, locationCode: yard.code })),
                errors: [],
              }),
          },
        });

        expect(outcome.status).toBe("held");
        const [row] = yield* listSourceDays(day);
        expect(row).toBeDefined();

        if (!row) throw new Error("Expected pyp day row");

        const delayMs = retryDelayMsForDay(row);

        if (attempt <= MAX_STORAGE_UNAVAILABLE_DEFERRALS) {
          expect(row.lastError).toBe(formatStorageUnavailableCooldownError(attempt));
          expect(delayMs).toBe(STORAGE_UNAVAILABLE_COOLDOWN_MS);
          expect(row.failedAttempts).toBe(0);

          if (attempt >= 2) {
            expect(
              dueSources({
                days: [row],
                enabledSources: ["pyp", "calton"],
                pausedSources: new Set(),
                nowMs: (row.lastCompletedAt ?? nowMs) + STORAGE_UNAVAILABLE_COOLDOWN_MS,
                lastPublishedAt,
                largeSources,
              }),
            ).toEqual(["calton", "pyp"]);
          }
        } else if (
          attempt <=
          MAX_STORAGE_UNAVAILABLE_DEFERRALS + MAX_CONSECUTIVE_INTERNAL_RETRIES
        ) {
          const retryNum = attempt - MAX_STORAGE_UNAVAILABLE_DEFERRALS;
          expect(row.lastError).toContain(
            `[internal retry ${retryNum}/${MAX_CONSECUTIVE_INTERNAL_RETRIES}]`,
          );
          expect(row.lastError).not.toContain("storage unavailable 1/");
          expect(delayMs).toBe(internalRetryDelayMs(retryNum));
          expect(row.failedAttempts).toBe(0);
        } else {
          const escalatedCount =
            attempt - MAX_STORAGE_UNAVAILABLE_DEFERRALS - MAX_CONSECUTIVE_INTERNAL_RETRIES;

          expect(row.lastError).toContain("Internal retry cap");
          expect(row.lastError).not.toContain("storage unavailable 1/");
          expect(delayMs).toBe(RETRY_DELAY_MS);
          expect(row.failedAttempts).toBe(escalatedCount);
          expect(alerts).toHaveLength(escalatedCount >= EXTERNAL_FAILURE_ALERT_THRESHOLD ? 1 : 0);
        }

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - ${delayMs + 1_000},
              last_completed_at = last_completed_at - ${delayMs + 1_000}
          WHERE source = 'pyp' AND day = ${day}::date`;
      }

      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.failedAttempts).toBe(EXTERNAL_FAILURE_ALERT_THRESHOLD);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("persistent retryable yard-guard SQL failure preserves finished crawl checkpoint, escalates 2m -> 5m -> 15m -> 30m -> 2h without recrawling supplier, alerts once, and publishes on recovery", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const aero = yield* setupPublishFailures(1000);
      aero.failAt(
        "yard guard",
        MAX_CONSECUTIVE_INTERNAL_RETRIES + EXTERNAL_FAILURE_ALERT_THRESHOLD,
      );

      // Attempts 1..4: progressive internal retries (2m -> 5m -> 15m -> 30m), 0 failed_attempts, 1 total crawl.
      for (let retry = 1; retry <= MAX_CONSECUTIVE_INTERNAL_RETRIES; retry += 1) {
        const outcome = yield* aero.run(`guard-timeout-${retry}`);
        expect(outcome.status).toBe("held");
        expect(aero.crawls()).toBe(1);
        expect(yield* aero.checkpoint).toMatchObject({ crawlCompleted: true });

        const row = yield* aero.row;
        expect(row).toBeDefined();

        if (!row) throw new Error("Expected aero row");

        const expectedDelay = INTERNAL_RETRY_BACKOFF_MS[retry - 1] ?? INTERNAL_RETRY_DELAY_MS;
        expect(row.failedAttempts).toBe(0);
        expect(row.lastError).toContain(
          `[internal retry ${retry}/${MAX_CONSECUTIVE_INTERNAL_RETRIES}]`,
        );
        expect(retryDelayMsForDay(row)).toBe(expectedDelay);
        expect(aero.terminalFailures).toHaveLength(0);
        expect(yield* aero.dueAfter(expectedDelay + 1_000)).toBe(true);
      }

      // Attempts 5..7: escalated to 2h spacing, failedAttempts 1..3, alerts ONCE at 3, still 1 total crawl.
      for (let escalated = 1; escalated <= EXTERNAL_FAILURE_ALERT_THRESHOLD; escalated += 1) {
        const outcome = yield* aero.run(`guard-escalated-${escalated}`);
        expect(outcome).toMatchObject({
          status: "held",
          error: expect.stringContaining("Internal retry cap"),
        });
        expect(aero.crawls()).toBe(1);
        expect(yield* aero.checkpoint).toMatchObject({ crawlCompleted: true });

        const row = yield* aero.row;
        expect(row).toBeDefined();

        if (!row) throw new Error("Expected aero row");

        expect(row.failedAttempts).toBe(escalated);
        expect(retryDelayMsForDay(row)).toBe(RETRY_DELAY_MS);
        expect(aero.terminalFailures).toHaveLength(
          escalated === EXTERNAL_FAILURE_ALERT_THRESHOLD ? 1 : 0,
        );
        expect(yield* aero.dueAfter(RETRY_DELAY_MS + 1_000)).toBe(true);
      }

      // Attempt 8: DB recovers -> publishes directly from saved checkpoint with zero extra supplier crawls.
      const recovered = yield* aero.run("guard-recovered");
      expect(recovered).toMatchObject({ status: "published", accepted: 1000, yards: 1 });
      expect(aero.crawls()).toBe(1);
      expect(yield* aero.checkpoint).toBeNull();
      expect(yield* aero.published).toEqual({ receipts: 1, publications: 1, vehicles: 1000 });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("stalled container 503 deferrals apply 2h backoff and alert on 3rd failure while 403/429 stalled deferrals keep refusal backoff", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      yield* seedSourceCensusBaseline({
        source: "calton",
        runId: "previous-calton",
        publishedAt: Date.now() - 86_400_000,
        accepted: 1_000,
        sha256: "c".repeat(64),
        yards: [{ code: "calton-main", accepted: 1_000 }],
      });

      const sql = yield* SqlClient.SqlClient;
      const day = new Date().toISOString().slice(0, 10);
      const checkpoints = new Map<string, ProgressCheckpoint>();

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const driveStalledCycles = (
        source: "aero" | "calton",
        deferralForCycle: (
          cycle: number,
        ) => NonNullable<import("./contracts.ts").ChunkResponse["deferral"]>,
      ) =>
        Effect.gen(function* () {
          const alerts: TerminalSourceFailure[] = [];

          for (let cycle = 1; cycle <= EXTERNAL_FAILURE_ALERT_THRESHOLD; cycle += 1) {
            // Seed a checkpoint with 4 prior zero-progress cooldowns so the next zero-progress
            // paused chunk trips MAX_CONSECUTIVE_ZERO_PROGRESS_COOLDOWNS (5th pass).
            checkpoints.set(`${day}:${source}`, {
              version: 1,
              source,
              day,
              cursor: { page: 1 },
              pagesProcessed: 1,
              raw: 0,
              processed: 0,
              rejected: 0,
              reportedDuplicates: 0,
              yards: [],
              vehicles: [],
              observed: [],
              consecutiveCooldowns: 4,
            });

            const deferral = deferralForCycle(cycle);

            const outcome = yield* runSourceDailyIngestion({
              source,
              day,
              runId: `${source}-stall-${cycle}`,
              progressStore,
              onTerminalFailure: (f) =>
                Effect.sync(() => {
                  alerts.push(f);
                }),
              runner: {
                runChunk: () =>
                  Effect.succeed({
                    source,
                    status: "paused",
                    terminal: false,
                    cursor: { page: 1 },
                    retryAfterMs: 600_000,
                    deferral,
                    pagesProcessed: 0,
                    raw: 0,
                    processed: 0,
                    rejected: 0,
                    duplicateVehicles: 0,
                    vehicles: [],
                    yards: [],
                    observedVins: [],
                    errors: [],
                  }),
              },
            });

            expect(outcome.status).toBe("held");
            expect(checkpoints.has(`${day}:${source}`)).toBe(false);

            const row = (yield* listSourceDays(day)).find((r) => r.source === source);
            expect(row).toBeDefined();

            if (!row) throw new Error(`Expected ${source} day row`);

            expect(row.failedAttempts).toBe(cycle);
            expect(row.lastError).toContain("stayed in cooldown for 5 consecutive passes");
            expect(alerts).toHaveLength(cycle === EXTERNAL_FAILURE_ALERT_THRESHOLD ? 1 : 0);

            if (source === "aero") {
              expect(row.lastError).not.toContain("Last deferral");
              expect(row.lastError).not.toContain("503");
              expect(row.lastError).not.toContain("Ingestion container warmup");
              expect(retryDelayMsForDay(row)).toBe(RETRY_DELAY_MS);
            } else {
              expect(row.lastError).toContain("Last deferral (");
              expect(retryDelayMsForDay(row)).toBe(refusalRetryDelayMs(cycle));
            }

            const delayMs = retryDelayMsForDay(row);

            yield* sql`UPDATE inventory.ingestion_source_day
              SET last_started_at = last_started_at - ${delayMs + 1_000},
                  last_completed_at = last_completed_at - ${delayMs + 1_000}
              WHERE source = ${source} AND day = ${day}::date`;
          }

          return alerts;
        });

      const aeroAlerts = yield* driveStalledCycles("aero", (cycle) => ({
        kind: "transient",
        status: 503,
        retryAfter: null,
        elapsedMs: 1_500,
        message:
          cycle === 2
            ? "Ingestion container engine fetch returned HTTP 503"
            : "Ingestion container warmup (/health) returned HTTP 503",
      }));

      expect(aeroAlerts).toHaveLength(1);
      expect(aeroAlerts[0]?.failedAttempts).toBe(EXTERNAL_FAILURE_ALERT_THRESHOLD);

      const caltonAlerts = yield* driveStalledCycles("calton", (cycle) => ({
        kind: "refusal",
        status: cycle === 2 ? 429 : 403,
        retryAfter: "600",
        elapsedMs: 900,
        message: cycle === 2 ? "HTTP 429 Too Many Requests" : "Cloudflare challenge HTTP 403",
      }));

      expect(caltonAlerts).toHaveLength(1);
      expect(caltonAlerts[0]?.failedAttempts).toBe(EXTERNAL_FAILURE_ALERT_THRESHOLD);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("adoptEarlierProgress skips yesterday's crawlCompleted checkpoint across UTC midnight instead of publishing it as today's census", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const nowMs = Date.now();
      const today = utcDay(nowMs);
      const yesterday = utcDay(nowMs - 86_400_000);
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");
      const yesterdayIso = new Date(nowMs - 3_600_000).toISOString();
      const todayIso = new Date(nowMs).toISOString();

      const yesterdayVehicles = Array.from({ length: 1_000 }, (_, i) =>
        makeVehicle("aero", yard.code, i, yesterdayIso),
      );

      const todayVehicles = Array.from({ length: 1_000 }, (_, i) =>
        makeVehicle("aero", yard.code, 2_000 + i, todayIso),
      );

      const checkpoints = new Map<string, ProgressCheckpoint>();

      checkpoints.set(`${yesterday}:aero`, {
        version: 1,
        source: "aero",
        day: yesterday,
        crawlStartedAt: nowMs - 2 * 3_600_000,
        cursor: null,
        crawlCompleted: true,
        pagesProcessed: 1,
        raw: yesterdayVehicles.length,
        processed: yesterdayVehicles.length,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [yard],
        vehicles: yesterdayVehicles,
        observed: yesterdayVehicles.map((v) => ({ vin: v.vin, locationCode: yard.code })),
      });

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const receivedCursors: unknown[] = [];

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day: today,
        runId: "fresh-today-after-crawl-completed",
        progressStore,
        resumeDays: 2,
        runner: {
          runChunk: (req) => {
            receivedCursors.push(req.cursor);

            return Effect.succeed({
              source: "aero",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: todayVehicles.length,
              processed: todayVehicles.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: todayVehicles,
              yards: [yard],
              observedVins: todayVehicles.map((v) => ({ vin: v.vin, locationCode: yard.code })),
              errors: [],
            });
          },
        },
      });

      expect(outcome).toMatchObject({ status: "published", accepted: 1_000, yards: 1 });
      expect(receivedCursors).toEqual([undefined]);

      const sql = yield* SqlClient.SqlClient;

      const rows = yield* sql<{ vin: string }>`SELECT vin FROM inventory.vehicle
        WHERE source = 'aero' AND missing_since_at IS NULL`;

      const liveVins = new Set(rows.map((r) => r.vin));
      const sampleToday = todayVehicles[0];
      const sampleYesterday = yesterdayVehicles[0];

      if (!sampleToday || !sampleYesterday) throw new Error("Expected sample vehicles");

      expect(liveVins.has(sampleToday.vin)).toBe(true);
      expect(liveVins.has(sampleYesterday.vin)).toBe(false);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("previously non-allowlisted multi-chunk source carries over yesterday's streamed checkpoint across UTC midnight and cleans up all carried-over R2 keys on publish", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;

      const source = "autorecycler" as const;
      const yesterday = "2026-12-24" as const;
      const today = "2026-12-25" as const;
      const tomorrow = "2026-12-26" as const;
      const crawlStartMs = Date.parse("2026-12-24T23:50:00Z");
      const todayMs = Date.parse("2026-12-25T00:05:00Z");
      const tomorrowMs = Date.parse("2026-12-26T00:05:00Z");
      const yard = makeYard(source, "ario-yard-1", "AutoRecycler Yard 1");

      yield* seedSourceCensusBaseline({
        source,
        runId: "autorecycler-baseline",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 1_015,
        sha256: "b".repeat(64),
        yards: [{ code: yard.code, accepted: 1_015 }],
      });

      const r2 = new Map<string, string>();

      const bucket: HandoffBucket = {
        put: (key, value) =>
          Effect.sync(() => {
            r2.set(key, value instanceof Uint8Array ? new TextDecoder().decode(value) : value);
          }),
        get: (key) =>
          Effect.sync(() => {
            const text = r2.get(key);

            return text !== undefined ? { text: () => Effect.succeed(text) } : null;
          }),
        delete: (keys) =>
          Effect.sync(() => {
            for (const key of Array.isArray(keys) ? keys : [keys]) r2.delete(key);
          }),
        list: (opts) =>
          Effect.sync(() => ({
            objects: [...r2.keys()]
              .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
              .sort()
              .map((key) => ({ key })),
            truncated: false,
          })),
      };

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readProgressCheckpoint(bucket, d, s),
        save: (cp) =>
          storeProgressCheckpoint(bucket, cp).pipe(
            Effect.as(true),
            Effect.catchCause(() => Effect.succeed(false)),
          ),
        clear: (d, s, opts) => clearProgressCheckpoint(bucket, d, s, opts).pipe(Effect.ignore),
        writePart: (key, vehicles) => storeStreamedVehiclePart(bucket, key, vehicles),
        readPart: (key) => readStreamedVehiclePart(bucket, key),
        deleteParts: (keys) => deleteBucketKeys(bucket, keys).pipe(Effect.ignore),
      };

      const chunk1Vehicles = Array.from({ length: 1_005 }, (_, i) => ({
        ...makeVehicle(source, yard.code, i + 1, "2026-12-24T23:50:00Z"),
        vin: `1PAPC000000${String(i + 1).padStart(6, "0")}`,
      }));

      const chunk2Vehicles = Array.from({ length: 10 }, (_, i) => ({
        ...makeVehicle(source, yard.code, i + 1_006, "2026-12-25T00:05:00Z"),
        vin: `1PAPC000000${String(i + 1_006).padStart(6, "0")}`,
      }));

      const chunk1Cursor = { source, locationId: 1, makeId: 10 };

      // 1. Yesterday 23:50Z: chunk 1 pauses at soft deadline and writes checkpoint + streamed part under yesterday.
      const clock1 = spyOn(Date, "now").mockReturnValue(crawlStartMs);

      try {
        const yOutcome = yield* runSourceDailyIngestion({
          source,
          day: yesterday,
          runId: "autorecycler-y1",
          resumeDays: resumeDaysForSource(source),
          deadlineMs: crawlStartMs,
          progressStore,
          runner: {
            runChunk: () =>
              Effect.succeed({
                source,
                status: "paused",
                terminal: false,
                cursor: chunk1Cursor,
                pagesProcessed: 1,
                raw: chunk1Vehicles.length,
                processed: chunk1Vehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: chunk1Vehicles,
                yards: [yard],
                observedVins: chunk1Vehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              }),
          },
        });

        expect(yOutcome).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
      } finally {
        clock1.mockRestore();
      }

      expect(r2.has(`progress/v2/${yesterday}/${source}.json`)).toBe(true);
      expect(
        [...r2.keys()].some((k) => k.startsWith(`progress/v2/${yesterday}/${source}/parts/`)),
      ).toBe(true);

      // 2. Today 00:05Z: adopts yesterday's checkpoint via generalized resumeDaysForSource("autorecycler") === 1 and publishes all 1,015 vehicles.
      const seenTodayCursors: unknown[] = [];
      const clock2 = spyOn(Date, "now").mockReturnValue(todayMs);

      try {
        const tOutcome = yield* runSourceDailyIngestion({
          source,
          day: today,
          runId: "autorecycler-t1",
          resumeDays: resumeDaysForSource(source),
          progressStore,
          runner: {
            runChunk: (req) => {
              seenTodayCursors.push(req.cursor);

              return Effect.succeed({
                source,
                status: "complete",
                terminal: true,
                cursor: { source, locationId: 2, makeId: 99 },
                pagesProcessed: 1,
                raw: chunk2Vehicles.length,
                processed: chunk2Vehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: chunk2Vehicles,
                yards: [yard],
                observedVins: chunk2Vehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(tOutcome).toMatchObject({ source, status: "published", accepted: 1_015 });
        expect(seenTodayCursors).toEqual([chunk1Cursor]);
      } finally {
        clock2.mockRestore();
      }

      // All carried-over checkpoint manifests AND yesterday's streamed parts are completely cleaned up on publish!
      expect([...r2.keys()]).toEqual([]);

      // 3. Tomorrow 00:05Z: starts completely fresh (never re-loads yesterday's checkpoint).
      const seenTomorrowCursors: unknown[] = [];
      const tomorrowVehicles = [...chunk1Vehicles, ...chunk2Vehicles];
      const clock3 = spyOn(Date, "now").mockReturnValue(tomorrowMs);

      try {
        const tmOutcome = yield* runSourceDailyIngestion({
          source,
          day: tomorrow,
          runId: "autorecycler-tm1",
          resumeDays: resumeDaysForSource(source),
          progressStore,
          runner: {
            runChunk: (req) => {
              seenTomorrowCursors.push(req.cursor);

              return Effect.succeed({
                source,
                status: "complete",
                terminal: true,
                cursor: { source, locationId: 2, makeId: 99 },
                pagesProcessed: 1,
                raw: tomorrowVehicles.length,
                processed: tomorrowVehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: tomorrowVehicles,
                yards: [yard],
                observedVins: tomorrowVehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(tmOutcome).toMatchObject({ source, status: "published", accepted: 1_015 });
        expect(seenTomorrowCursors).toEqual([undefined]);
      } finally {
        clock3.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("does not carry over yesterday's checkpoint when yesterday already published, nor >1-day stale checkpoints, nor opted-out vanderhaags", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;

      const twoDaysAgo = "2026-12-23" as const;
      const yesterday = "2026-12-24" as const;
      const today = "2026-12-25" as const;
      const todayMs = Date.parse("2026-12-25T02:00:00Z");

      // Case A: Already-published yesterday MUST NOT carry over even if an orphaned R2 checkpoint exists under yesterday.
      const cmYard = makeYard("citymotors", "cm-1", "City Motors 1");

      yield* seedSourceCensusBaseline({
        source: "citymotors",
        runId: "citymotors-prior-baseline",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 60,
        sha256: "e".repeat(64),
        yards: [{ code: cmYard.code, accepted: 60 }],
      });

      const cmVehicles = Array.from({ length: 60 }, (_, i) => ({
        ...makeVehicle("citymotors", cmYard.code, i + 1, "2026-12-24T12:00:00Z"),
        vin: `1CMTC000000${String(i + 1).padStart(6, "0")}`,
      }));

      // Publish yesterday legitimately so publishedRunForDay("citymotors", yesterday) is non-null.
      const yesterdayClock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-24T12:00:00Z"));

      try {
        const yPub = yield* runSourceDailyIngestion({
          source: "citymotors",
          day: yesterday,
          runId: "citymotors-yesterday-published",
          resumeDays: resumeDaysForSource("citymotors"),
          runner: {
            runChunk: () =>
              Effect.succeed({
                source: "citymotors",
                status: "complete",
                terminal: true,
                cursor: { source: "citymotors", phase: "complete" },
                pagesProcessed: 1,
                raw: cmVehicles.length,
                processed: cmVehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: cmVehicles,
                yards: [cmYard],
                observedVins: cmVehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              }),
          },
        });

        expect(yPub).toMatchObject({ status: "published", accepted: 60 });
      } finally {
        yesterdayClock.mockRestore();
      }

      const cmCheckpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      cmCheckpoints.set(`${yesterday}:citymotors`, {
        version: 1,
        source: "citymotors",
        day: yesterday,
        crawlStartedAt: Date.parse("2026-12-24T23:00:00Z"),
        cursor: { source: "citymotors", phase: "details", day: 20811 },
        pagesProcessed: 5,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const seenCmCursors: unknown[] = [];

      // Case B: >1-day stale checkpoint (2 days ago) MUST NOT carry over for a 1-day source (michigantruck).
      const mtYard = makeYard("michigantruck", "mt-1", "Michigan Truck 1");

      yield* seedSourceCensusBaseline({
        source: "michigantruck",
        runId: "mt-prior",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 60,
        sha256: "f".repeat(64),
        yards: [{ code: mtYard.code, accepted: 60 }],
      });

      const mtCheckpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      mtCheckpoints.set(`${twoDaysAgo}:michigantruck`, {
        version: 1,
        source: "michigantruck",
        day: twoDaysAgo,
        crawlStartedAt: Date.parse("2026-12-23T23:50:00Z"),
        cursor: { source: "michigantruck", page: 4 },
        pagesProcessed: 4,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const mtVehicles = Array.from({ length: 60 }, (_, i) => ({
        ...makeVehicle("michigantruck", mtYard.code, i + 1, "2026-12-25T02:00:00Z"),
        vin: `1MTRC000000${String(i + 1).padStart(6, "0")}`,
      }));

      const seenMtCursors: unknown[] = [];

      // Case C: Opted-out vanderhaags (resumeDaysForSource === 0) MUST NOT carry over across UTC midnight.
      const vhYard = makeYard("vanderhaags", "vh-1", "Vander Haags 1");

      yield* seedSourceCensusBaseline({
        source: "vanderhaags",
        runId: "vh-prior",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 710,
        sha256: "9".repeat(64),
        yards: [{ code: vhYard.code, accepted: 710 }],
      });

      const vhCheckpoints = new Map<string, import("./handoff-store.ts").ProgressCheckpoint>();

      vhCheckpoints.set(`${yesterday}:vanderhaags`, {
        version: 1,
        source: "vanderhaags",
        day: yesterday,
        crawlStartedAt: Date.parse("2026-12-24T23:50:00Z"),
        cursor: { source: "vanderhaags", phase: "details" },
        pagesProcessed: 3,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const vhVehicles = Array.from({ length: 710 }, (_, i) => ({
        ...makeVehicle("vanderhaags", vhYard.code, i + 1, "2026-12-25T02:00:00Z"),
        vin: `1VHAG000000${String(i + 1).padStart(6, "0")}`,
      }));

      const seenVhCursors: unknown[] = [];

      const mapStore = (map: Map<string, import("./handoff-store.ts").ProgressCheckpoint>) => ({
        load: (
          d: typeof import("./contracts.ts").IngestionDay.Type,
          s: import("@junkyard-index/inventory/source").IngestionSource,
        ) => readMapCheckpoint(map, d, s),
        save: (cp: import("./handoff-store.ts").ProgressCheckpoint) =>
          Effect.sync(() => {
            map.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (
          d: typeof import("./contracts.ts").IngestionDay.Type,
          s: import("@junkyard-index/inventory/source").IngestionSource,
        ) =>
          Effect.sync(() => {
            map.delete(`${d}:${s}`);
          }),
      });

      const clock = spyOn(Date, "now").mockReturnValue(todayMs);

      try {
        const cmOut = yield* runSourceDailyIngestion({
          source: "citymotors",
          day: today,
          runId: "citymotors-today-fresh",
          resumeDays: resumeDaysForSource("citymotors"),
          progressStore: mapStore(cmCheckpoints),
          runner: {
            runChunk: (req) => {
              seenCmCursors.push(req.cursor);

              return Effect.succeed({
                source: "citymotors",
                status: "complete",
                terminal: true,
                cursor: { source: "citymotors", phase: "complete" },
                pagesProcessed: 1,
                raw: cmVehicles.length,
                processed: cmVehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: cmVehicles,
                yards: [cmYard],
                observedVins: cmVehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(cmOut).toMatchObject({ status: "published", accepted: 60 });
        expect(seenCmCursors).toEqual([undefined]);

        const mtOut = yield* runSourceDailyIngestion({
          source: "michigantruck",
          day: today,
          runId: "mt-today-fresh",
          resumeDays: resumeDaysForSource("michigantruck"),
          progressStore: mapStore(mtCheckpoints),
          runner: {
            runChunk: (req) => {
              seenMtCursors.push(req.cursor);

              return Effect.succeed({
                source: "michigantruck",
                status: "complete",
                terminal: true,
                cursor: { source: "michigantruck", page: 1 },
                pagesProcessed: 1,
                raw: mtVehicles.length,
                processed: mtVehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: mtVehicles,
                yards: [mtYard],
                observedVins: mtVehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(mtOut).toMatchObject({ status: "published", accepted: 60 });
        expect(seenMtCursors).toEqual([undefined]);

        expect(resumeDaysForSource("vanderhaags")).toBe(0);

        const vhOut = yield* runSourceDailyIngestion({
          source: "vanderhaags",
          day: today,
          runId: "vh-today-fresh",
          resumeDays: resumeDaysForSource("vanderhaags"),
          progressStore: mapStore(vhCheckpoints),
          runner: {
            runChunk: (req) => {
              seenVhCursors.push(req.cursor);

              return Effect.succeed({
                source: "vanderhaags",
                status: "complete",
                terminal: true,
                cursor: { source: "vanderhaags", phase: "complete" },
                pagesProcessed: 1,
                raw: vhVehicles.length,
                processed: vhVehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: vhVehicles,
                yards: [vhYard],
                observedVins: vhVehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(vhOut).toMatchObject({ status: "published", accepted: 710 });
        expect(seenVhCursors).toEqual([undefined]);
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("clearsalvage same-day hour/body bound expiry triggers fast EXPIRED_LIFETIME_RESTART_ERROR and clears stale checkpoint without burning failed_attempts", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      expect(resumeDaysForSource("clearsalvage")).toBe(0);

      const day = "2026-12-25" as const;
      const nowMs = Date.parse("2026-12-25T10:15:00Z");
      const yard = makeYard("clearsalvage", "clearsalvage", "Clear Salvage");

      yield* seedSourceCensusBaseline({
        source: "clearsalvage",
        runId: "clearsalvage-prior",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 65,
        sha256: "c".repeat(64),
        yards: [{ code: yard.code, accepted: 65 }],
      });

      const checkpoints = new Map<string, ProgressCheckpoint>();

      checkpoints.set(`${day}:clearsalvage`, {
        version: 1,
        source: "clearsalvage",
        day,
        crawlStartedAt: nowMs - 65 * 60_000,
        cursor: { source: "clearsalvage", phase: "details" },
        pagesProcessed: 4,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const clock = spyOn(Date, "now").mockReturnValue(nowMs);

      try {
        const outcome = yield* runSourceDailyIngestion({
          source: "clearsalvage",
          day,
          runId: "clearsalvage-expired-1",
          resumeDays: resumeDaysForSource("clearsalvage"),
          progressStore,
          runner: {
            runChunk: () =>
              Effect.succeed({
                source: "clearsalvage",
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
                errors: [
                  "Persisted Clear Salvage hour/body bound is exhausted; inspect the source and start a new census",
                ],
                failureKind: "transient",
              }),
          },
        });

        expect(outcome).toMatchObject({
          source: "clearsalvage",
          status: "held",
          error: EXPIRED_LIFETIME_RESTART_ERROR,
        });
        expect(checkpoints.has(`${day}:clearsalvage`)).toBe(false);

        const [dayRow] = yield* listSourceDays(day);

        expect(dayRow?.failedAttempts).toBe(0);
        expect(dayRow?.lastError).toBe(EXPIRED_LIFETIME_RESTART_ERROR);
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("carried-over crawl crossing 24h before direct or deferred publish returns EXPIRED_LIFETIME_RESTART_ERROR with 0 failed_attempts and 15s restart", async () => {
  const yesterday = "2026-12-24" as const;
  const today = "2026-12-25" as const;
  const crawlStartMs = Date.parse("2026-12-24T04:10:00Z");
  const resumeMs = Date.parse("2026-12-25T04:05:00Z");
  const finishMs = Date.parse("2026-12-25T04:12:00Z");

  // Case 1: Direct publish crosses 24h mid-chunk (started Dec 24 04:10Z -> resumed Dec 25 04:05Z -> finished 04:12Z).
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const yard = makeYard("citymotors", "cm-24h", "City Motors 24h");

      yield* seedSourceCensusBaseline({
        source: "citymotors",
        runId: "citymotors-24h-prior",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 60,
        sha256: "d".repeat(64),
        yards: [{ code: yard.code, accepted: 60 }],
      });

      const vehicles = Array.from({ length: 60 }, (_, i) => ({
        ...makeVehicle("citymotors", yard.code, i + 1, "2026-12-25T04:12:00Z"),
        vin: `2CMTC000000${String(i + 1).padStart(6, "0")}`,
      }));

      const checkpoints = new Map<string, ProgressCheckpoint>();

      checkpoints.set(`${yesterday}:citymotors`, {
        version: 1,
        source: "citymotors",
        day: yesterday,
        crawlStartedAt: crawlStartMs,
        cursor: { source: "citymotors", phase: "details", day: 20811 },
        pagesProcessed: 10,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) => readMapCheckpoint(checkpoints, d, s),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      let now = resumeMs;
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      const seenCursors: unknown[] = [];

      try {
        const firstPass = yield* runSourceDailyIngestion({
          source: "citymotors",
          day: today,
          runId: "citymotors-24h-direct-1",
          resumeDays: resumeDaysForSource("citymotors"),
          progressStore,
          runner: {
            runChunk: (req) => {
              seenCursors.push(req.cursor);
              now = finishMs;

              return Effect.succeed({
                source: "citymotors",
                status: "complete",
                terminal: true,
                cursor: { source: "citymotors", phase: "complete" },
                pagesProcessed: 2,
                raw: vehicles.length,
                processed: vehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles,
                yards: [yard],
                observedVins: vehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(firstPass).toMatchObject({
          source: "citymotors",
          status: "held",
          error: EXPIRED_LIFETIME_RESTART_ERROR,
        });
        expect(checkpoints.size).toBe(0);

        const [afterFirst] = yield* listSourceDays(today);

        expect(afterFirst?.failedAttempts).toBe(0);
        expect(afterFirst !== undefined ? retryDelayMsForDay(afterFirst) : null).toBe(
          CHECKPOINT_RESUME_DELAY_MS,
        );

        // 15 seconds later, the fresh pass claims immediately and publishes cleanly (no 2h delay).
        now = finishMs + CHECKPOINT_RESUME_DELAY_MS;

        const secondPass = yield* runSourceDailyIngestion({
          source: "citymotors",
          day: today,
          runId: "citymotors-24h-direct-2",
          resumeDays: resumeDaysForSource("citymotors"),
          progressStore,
          runner: {
            runChunk: (req) => {
              seenCursors.push(req.cursor);

              return Effect.succeed({
                source: "citymotors",
                status: "complete",
                terminal: true,
                cursor: { source: "citymotors", phase: "complete" },
                pagesProcessed: 2,
                raw: vehicles.length,
                processed: vehicles.length,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles,
                yards: [yard],
                observedVins: vehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: v.locationCode,
                })),
                errors: [],
              });
            },
          },
        });

        expect(secondPass).toMatchObject({
          source: "citymotors",
          status: "published",
          accepted: 60,
        });
        expect(seenCursors).toEqual([
          { source: "citymotors", phase: "details", day: 20811 },
          undefined,
        ]);
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );

  // Case 2: Deferred publish checkpoint crossing 24h also restarts in 15s with 0 failed_attempts.
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const yard = makeYard("citymotors", "cm-24h-def", "City Motors Deferred 24h");

      yield* seedSourceCensusBaseline({
        source: "citymotors",
        runId: "citymotors-def-24h-prior",
        publishedAt: Date.parse("2026-12-20T06:00:00Z"),
        accepted: 60,
        sha256: "e".repeat(64),
        yards: [{ code: yard.code, accepted: 60 }],
      });

      const checkpoints = new Map<string, ProgressCheckpoint>();

      checkpoints.set(`${today}:citymotors`, {
        version: 1,
        source: "citymotors",
        day: today,
        crawlStartedAt: crawlStartMs,
        cursor: { source: "citymotors", phase: "complete" },
        pendingPublish: {
          source: "citymotors",
          day: today,
          runId: "citymotors-pending-1",
          closureSha256: "f".repeat(64),
        },
        pagesProcessed: 0,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
      });

      let deferredNow = resumeMs;

      const progressStore: import("./census-driver.ts").ProgressCheckpointStore = {
        load: (d, s) =>
          readMapCheckpoint(checkpoints, d, s).pipe(
            Effect.tap((res) =>
              Effect.sync(() => {
                if (res.status === "found") deferredNow = finishMs;
              }),
            ),
          ),
        save: (cp) =>
          Effect.sync(() => {
            checkpoints.set(`${cp.day}:${cp.source}`, cp);

            return true;
          }),
        clear: (d, s) =>
          Effect.sync(() => {
            checkpoints.delete(`${d}:${s}`);
          }),
      };

      const clock = spyOn(Date, "now").mockImplementation(() => deferredNow);

      try {
        const outcome = yield* runSourceDailyIngestion({
          source: "citymotors",
          day: today,
          runId: "citymotors-def-24h-check",
          resumeDays: resumeDaysForSource("citymotors"),
          progressStore,
          runner: {
            runChunk: () => Effect.die("deferred publish should abort before running chunks"),
          },
        });

        expect(outcome).toMatchObject({
          source: "citymotors",
          status: "held",
          error: EXPIRED_LIFETIME_RESTART_ERROR,
        });
        expect(checkpoints.has(`${today}:citymotors`)).toBe(false);

        const [dayRow] = yield* listSourceDays(today);

        expect(dayRow?.failedAttempts).toBe(0);
        expect(dayRow !== undefined ? retryDelayMsForDay(dayRow) : null).toBe(
          CHECKPOINT_RESUME_DELAY_MS,
        );
      } finally {
        clock.mockRestore();
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
