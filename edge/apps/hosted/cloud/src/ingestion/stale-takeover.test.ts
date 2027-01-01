import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertInbox } from "../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createLiveModelCount } from "../migrations/live-model-count.ts";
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
import {
  CONTAINER_CHUNK_TIMEOUT_MS,
  HARD_PASS_TIMEOUT_MS,
  SOFT_PASS_DEADLINE_MS,
} from "../ingestion-worker.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { previousSourceCensus, seedSourceCensusBaseline } from "../publication/source.ts";
import { runSourceDailyIngestion, type ProgressCheckpointStore } from "./census-driver.ts";
import {
  IngestionDay,
  type ChunkRequest,
  type ChunkResponse,
  type IngestionSourceDay,
} from "./contracts.ts";
import {
  listSourceDays,
  publishedRunForDay,
  recordAttemptPublished,
  recordAttemptStart,
  recordAttemptStop,
} from "./day-store.ts";
import type { ProgressCheckpoint, StreamedPartReadResult } from "./handoff-store.ts";
import {
  CHECKPOINT_RESUME_DELAY_MS,
  dueSources,
  IN_FLIGHT_CONFLICT_WINDOW_MS,
  isCheckpointResumeError,
  isStaleInFlight,
  MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
  RETRY_DELAY_MS,
  STALE_IN_FLIGHT_TAKEOVER_MS,
} from "./schedule.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

useIngestionTestClock();

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-08-12");
const T0 = Date.parse(`${DAY}T10:00:00.000Z`);
const DAY_MS = 86_400_000;

const makeYard = (code = "main"): CensusYard => ({
  source: "speedys",
  code,
  name: `Speedys ${code}`,
  operator: null,
  address: null,
  city: "Dayton",
  state: "OH",
  postalCode: null,
  lat: 39.75,
  lng: -84.19,
  websiteUrl: null,
  phone: null,
  email: null,
});

const makeVehicle = (vin: string, availableDate = "2026-08-11"): CensusVehicle => ({
  source: "speedys",
  year: 2018,
  make: "Honda",
  model: "Civic",
  vin,
  locationCode: "main",
  locationName: "Speedys main",
  locationCity: "Dayton",
  state: "Ohio",
  stateAbbr: "OH",
  lat: 39.75,
  lng: -84.19,
  color: "Silver",
  stockNumber: null,
  imageUrl: null,
  detailsUrl: null,
  partsUrl: null,
  pricesUrl: null,
  section: null,
  row: null,
  space: null,
  engine: null,
  trim: null,
  transmission: null,
  availableDate,
});

const setupDb = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createSearch;
  yield* addPackedSearchCards;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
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
  yield* createDefaultCountReceipt;
  yield* createAlertHandoff;
  yield* createAlertInbox;
  yield* createSourceCensus;
  yield* createNativeYardDirectory;
  yield* createSourcePause;
  yield* createVehicleObservation;
  yield* createIngestionSourceDay;
  yield* addIngestionSourceDayFailedAttempts;
  yield* createYardPoints;
  yield* verifyFromYardPoints;
  yield* createLiveModelCount;
  yield* allowSameDayOperatorRepublish;
});

function createMemoryCheckpointStore(): ProgressCheckpointStore & {
  readonly checkpoints: Map<string, ProgressCheckpoint>;
  readonly parts: Map<string, readonly CensusVehicle[]>;
} {
  const checkpoints = new Map<string, ProgressCheckpoint>();
  const parts = new Map<string, readonly CensusVehicle[]>();

  return {
    checkpoints,
    parts,
    load: (day, source) => {
      const checkpoint = checkpoints.get(`${day}:${source}`);

      return Effect.succeed(
        checkpoint === undefined
          ? ({ status: "missing" } as const)
          : ({ status: "found", checkpoint } as const),
      );
    },
    save: (checkpoint) =>
      Effect.sync(() => {
        checkpoints.set(`${checkpoint.day}:${checkpoint.source}`, checkpoint);

        return true;
      }),
    clear: (day, source, options) =>
      Effect.sync(() => {
        const prior = checkpoints.get(`${day}:${source}`);
        checkpoints.delete(`${day}:${source}`);

        if (!options?.keepParts && prior?.version === 2) {
          for (const ref of prior.streamedParts) parts.delete(ref.key);
        }

        if (options?.extraPartKeys) {
          for (const key of options.extraPartKeys) parts.delete(key);
        }
      }),
    writePart: (key, vehicles) =>
      Effect.sync(() => {
        parts.set(key, [...vehicles]);
      }),
    readPart: (key) =>
      Effect.sync((): StreamedPartReadResult => {
        const found = parts.get(key);

        return found ? { status: "found", vehicles: [...found] } : { status: "missing" };
      }),
    deleteParts: (keys) =>
      Effect.sync(() => {
        for (const key of keys) parts.delete(key);
      }),
  };
}

describe("non-overlap timing proof and stale in-flight schedule rules", () => {
  test("hard pass timeout strictly separates live execution from Cloudflare 15m wall limit and stale takeover window", () => {
    const cloudflareWallLimitMs = 15 * 60 * 1000;
    const maxCleanupBudgetMs = 30 * 1000;

    expect(SOFT_PASS_DEADLINE_MS + CONTAINER_CHUNK_TIMEOUT_MS).toBeLessThan(HARD_PASS_TIMEOUT_MS);
    expect(HARD_PASS_TIMEOUT_MS + maxCleanupBudgetMs).toBeLessThan(cloudflareWallLimitMs);
    expect(cloudflareWallLimitMs).toBeLessThan(STALE_IN_FLIGHT_TAKEOVER_MS);
    expect(STALE_IN_FLIGHT_TAKEOVER_MS).toBe(IN_FLIGHT_CONFLICT_WINDOW_MS);
  });

  test("dueSources blocks live passes before takeover window, allows stale takeover after, and never lets cron touch dead republishes or holdOpen rows", () => {
    const orphanNormal: IngestionSourceDay = {
      source: "autorecycler",
      day: DAY,
      attempts: 3,
      failedAttempts: 0,
      published: false,
      validationRejected: false,
      lastStartedAt: T0,
      lastCompletedAt: null,
      lastRunId: "dead-normal-run",
      lastError: null,
    };

    const orphanRepublish: IngestionSourceDay = {
      source: "autorecycler",
      day: DAY,
      attempts: 4,
      failedAttempts: 0,
      published: true,
      validationRejected: false,
      lastStartedAt: T0,
      lastCompletedAt: null,
      lastRunId: "dead-republish-run",
      lastError: null,
    };

    const explicitHoldOpen: IngestionSourceDay = {
      source: "aero",
      day: DAY,
      attempts: 1,
      failedAttempts: 0,
      published: false,
      validationRejected: false,
      lastStartedAt: T0,
      lastCompletedAt: null,
      lastRunId: "hold-open-run",
      lastError:
        "Supplier requested a cooldown of 60000 ms. Reconcile the original attempt before resuming.",
    };

    // 1. Live pass before takeover window cannot overlap.
    expect(isStaleInFlight(orphanNormal, T0 + STALE_IN_FLIGHT_TAKEOVER_MS - 1)).toBe(false);
    expect(
      dueSources({
        days: [orphanNormal],
        enabledSources: ["autorecycler"],
        pausedSources: new Set(),
        nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS - 1,
      }),
    ).toEqual([]);

    // 2. After takeover window, normal cron takes over dead unpublished pass.
    expect(isStaleInFlight(orphanNormal, T0 + STALE_IN_FLIGHT_TAKEOVER_MS)).toBe(true);
    expect(
      dueSources({
        days: [orphanNormal],
        enabledSources: ["autorecycler"],
        pausedSources: new Set(),
        nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS,
      }),
    ).toEqual(["autorecycler"]);

    // 3. Dead republish on published=true day: blocked before window, taken over by republish=true after window,
    //    and NEVER triggered by normal cron (republish=false) before or after window.
    expect(
      dueSources({
        days: [orphanRepublish],
        enabledSources: ["autorecycler"],
        pausedSources: new Set(),
        nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS - 1,
        republish: true,
      }),
    ).toEqual([]);

    expect(
      dueSources({
        days: [orphanRepublish],
        enabledSources: ["autorecycler"],
        pausedSources: new Set(),
        nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS,
        republish: true,
      }),
    ).toEqual(["autorecycler"]);

    expect(
      dueSources({
        days: [orphanRepublish],
        enabledSources: ["autorecycler"],
        pausedSources: new Set(),
        nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS * 3,
        republish: false,
      }),
    ).toEqual([]);

    // 4. Explicit holdOpen supplier cooldown (lastError !== null) is never auto-taken over.
    expect(isStaleInFlight(explicitHoldOpen, T0 + STALE_IN_FLIGHT_TAKEOVER_MS * 5)).toBe(false);
    expect(
      dueSources({
        days: [explicitHoldOpen],
        enabledSources: ["aero"],
        pausedSources: new Set(),
        nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS * 5,
      }),
    ).toEqual([]);

    // 5. Exhausted MAX_CHECKPOINT_ATTEMPTS_PER_DAY blocks takeover.
    expect(
      dueSources({
        days: [{ ...orphanNormal, attempts: MAX_CHECKPOINT_ATTEMPTS_PER_DAY }],
        enabledSources: ["autorecycler"],
        pausedSources: new Set(),
        nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS * 2,
      }),
    ).toEqual([]);
  });
});

describe("SQL CAS takeover invariants in recordAttemptStart", () => {
  test("blocks live overlap, atomically takes over orphaned rows without incrementing failed_attempts, enforces single winner on concurrent takeover, and protects published=true from cron", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createInventory;
        yield* createIngestionSourceDay;
        yield* addIngestionSourceDayFailedAttempts;

        // Start a normal pass (leaves last_completed_at = NULL, last_error = NULL).
        const initial = yield* recordAttemptStart({
          source: "autorecycler",
          day: DAY,
          runId: "run-1-killed",
          startedAt: T0,
        });

        expect(initial).toEqual({ attempts: 1, failedAttempts: 0, previousError: null });

        // 1ms before takeover window: cannot overlap!
        const beforeCutoff = yield* recordAttemptStart({
          source: "autorecycler",
          day: DAY,
          runId: "run-2-too-early",
          startedAt: T0 + STALE_IN_FLIGHT_TAKEOVER_MS - 1,
        });

        expect(beforeCutoff).toBeNull();

        // Exactly at takeover window: two concurrent callers race for takeover -> exact 1 winner!
        const takeoverAt = T0 + STALE_IN_FLIGHT_TAKEOVER_MS;

        const [raceA, raceB] = yield* Effect.all(
          [
            recordAttemptStart({
              source: "autorecycler",
              day: DAY,
              runId: "takeover-winner-or-loser-a",
              startedAt: takeoverAt,
            }),
            recordAttemptStart({
              source: "autorecycler",
              day: DAY,
              runId: "takeover-winner-or-loser-b",
              startedAt: takeoverAt,
            }),
          ],
          { concurrency: "unbounded" },
        );

        const winners = [raceA, raceB].filter((r) => r !== null);
        expect(winners).toHaveLength(1);
        expect(winners[0]).toEqual({ attempts: 2, failedAttempts: 0, previousError: null });

        const [rowAfterTakeover] = yield* listSourceDays(DAY);
        expect(rowAfterTakeover?.attempts).toBe(2);
        expect(rowAfterTakeover?.failedAttempts).toBe(0);
        expect(rowAfterTakeover?.lastStartedAt).toBe(takeoverAt);
        expect(rowAfterTakeover?.lastCompletedAt).toBeNull();
        expect(rowAfterTakeover?.lastRunId).toMatch(/^takeover-winner-or-loser-[ab]$/);

        // Late completion from the superseded dead run cannot touch the new winner's row.
        const staleStop = yield* recordAttemptStop({
          source: "autorecycler",
          day: DAY,
          runId: "run-1-killed",
          completedAt: takeoverAt + 500,
          validationRejected: false,
          error: "Late zombie stop",
        });

        expect(staleStop).toBeNull();

        // New winner publishes cleanly.
        yield* recordAttemptPublished({
          source: "autorecycler",
          day: DAY,
          runId: rowAfterTakeover?.lastRunId ?? "",
          completedAt: takeoverAt + 5_000,
        });

        // Start a same-day republish, then kill it mid-pass (leaves published=true, last_completed_at=NULL).
        const repubStartAt = takeoverAt + 60_000;

        const repubClaim = yield* recordAttemptStart({
          source: "autorecycler",
          day: DAY,
          runId: "repub-1-killed",
          startedAt: repubStartAt,
          allowRepublish: true,
        });

        expect(repubClaim?.attempts).toBe(3);

        // Regular cron (allowRepublish: false) CANNOT take over dead republish even after takeover window!
        const cronStaleAttempt = yield* recordAttemptStart({
          source: "autorecycler",
          day: DAY,
          runId: "cron-should-not-take-over",
          startedAt: repubStartAt + STALE_IN_FLIGHT_TAKEOVER_MS + 60_000,
          allowRepublish: false,
        });

        expect(cronStaleAttempt).toBeNull();

        // Operator republish before window is blocked; after window takes over without incrementing failed_attempts.
        const repubTooEarly = yield* recordAttemptStart({
          source: "autorecycler",
          day: DAY,
          runId: "repub-too-early",
          startedAt: repubStartAt + STALE_IN_FLIGHT_TAKEOVER_MS - 1,
          allowRepublish: true,
        });

        expect(repubTooEarly).toBeNull();

        const repubTakeover = yield* recordAttemptStart({
          source: "autorecycler",
          day: DAY,
          runId: "repub-2-takeover",
          startedAt: repubStartAt + STALE_IN_FLIGHT_TAKEOVER_MS,
          allowRepublish: true,
        });

        expect(repubTakeover).toEqual({ attempts: 4, failedAttempts: 0, previousError: null });

        const [repubRow] = yield* listSourceDays(DAY);
        expect(repubRow?.published).toBe(true);
        expect(repubRow?.failedAttempts).toBe(0);
        expect(repubRow?.lastRunId).toBe("repub-2-takeover");

        // Explicit holdOpen supplier cooldown (last_error IS NOT NULL) is never taken over.
        yield* sql`INSERT INTO inventory.ingestion_source_day
          (source, day, attempts, failed_attempts, published, validation_rejected, last_started_at, last_completed_at, last_run_id, last_error)
          VALUES ('aero', ${DAY}::date, 1, 0, false, false, ${T0}, NULL, 'aero-hold', 'Supplier requested a cooldown of 60000 ms.')`;

        const holdOpenTakeover = yield* recordAttemptStart({
          source: "aero",
          day: DAY,
          runId: "aero-takeover",
          startedAt: T0 + STALE_IN_FLIGHT_TAKEOVER_MS * 3,
        });

        expect(holdOpenTakeover).toBeNull();

        // Bounded by MAX_CHECKPOINT_ATTEMPTS_PER_DAY.
        yield* sql`INSERT INTO inventory.ingestion_source_day
          (source, day, attempts, failed_attempts, published, validation_rejected, last_started_at, last_completed_at, last_run_id, last_error)
          VALUES ('army', ${DAY}::date, ${MAX_CHECKPOINT_ATTEMPTS_PER_DAY}, 0, false, false, ${T0}, NULL, 'army-cap', NULL)`;

        const cappedTakeover = yield* recordAttemptStart({
          source: "army",
          day: DAY,
          runId: "army-over-cap",
          startedAt: T0 + STALE_IN_FLIGHT_TAKEOVER_MS * 3,
        });

        expect(cappedTakeover).toBeNull();
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });
});

describe("end-to-end takeover recovery and hard deadline abort in census-driver", () => {
  test("hardDeadlineMs aborts a hung live pass cleanly, closes last_completed_at, and preserves saved R2 checkpoint", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const store = createMemoryCheckpointStore();
        const v1 = makeVehicle("1HGCM82633A000001");

        // Pre-seed a saved v2 checkpoint from an earlier pass.
        store.checkpoints.set(`${today}:speedys`, {
          version: 2,
          source: "speedys",
          day: today,
          crawlStartedAt: now - 60_000,
          cursor: { page: 2 },
          pagesProcessed: 1,
          raw: 1,
          processed: 1,
          rejected: 0,
          reportedDuplicates: 0,
          yards: [makeYard("main")],
          vehicles: [v1],
          observed: [],
          streamedParts: [],
          vinYards: [],
        });

        const hangingRunner = {
          runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> => Effect.never,
        };

        const runStartMs = Date.now();

        const outcome = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "hung-run-1",
          runner: hangingRunner,
          hardDeadlineMs: runStartMs + 50,
          progressStore: store,
        });

        expect(outcome.status).toBe("held");

        if (outcome.status === "held") {
          expect(outcome.error).toContain("hard deadline");
        }

        // Row is cleanly closed (not orphaned) and R2 checkpoint is preserved.
        const [dayState] = yield* listSourceDays(today);
        expect(dayState?.lastCompletedAt).not.toBeNull();
        expect(dayState?.lastRunId).toBe("hung-run-1");
        expect(store.checkpoints.has(`${today}:speedys`)).toBe(true);
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("taking over a killed pass resumes cleanly from saved R2 streamed parts without losing work for both normal cron and republish: true", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const store = createMemoryCheckpointStore();
        const yesterday = new Date(now - DAY_MS).toISOString().slice(0, 10);
        const v1 = makeVehicle("1HGCM82633A000001", yesterday);
        const v2 = makeVehicle("1HGCM82633A000002", yesterday);
        const v3 = makeVehicle("1HGCM82633A000003", today);
        const seenCursors: unknown[] = [];

        const twoChunkRunner = (extraVehicle?: CensusVehicle) => ({
          runChunk: (req: ChunkRequest): Effect.Effect<ChunkResponse> =>
            Effect.sync(() => {
              seenCursors.push(req.cursor ?? null);

              if (req.cursor === undefined) {
                return {
                  source: "speedys" as const,
                  status: "paused" as const,
                  terminal: false,
                  cursor: { page: 2 },
                  pagesProcessed: 1,
                  raw: 1,
                  processed: 1,
                  duplicateVehicles: 0,
                  rejected: 0,
                  yards: [makeYard("main")],
                  vehicles: [v1],
                  observedVins: [{ vin: v1.vin, locationCode: "main" }],
                  errors: [],
                };
              }

              const tail = extraVehicle ? [v2, extraVehicle] : [v2];

              return {
                source: "speedys" as const,
                status: "complete" as const,
                terminal: true,
                cursor: { page: 3 },
                pagesProcessed: 1,
                raw: tail.length,
                processed: tail.length,
                duplicateVehicles: 0,
                rejected: 0,
                yards: [makeYard("main")],
                vehicles: tail,
                observedVins: tail.map((v) => ({ vin: v.vin, locationCode: "main" })),
                errors: [],
              };
            }),
        });

        // 1. Pass 1 saves a v2 checkpoint after chunk 1.
        const pass1 = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "normal-pass-1",
          runner: twoChunkRunner(),
          deadlineMs: now - 1,
          progressStore: store,
        });

        expect(pass1.status).toBe("held");
        expect(seenCursors).toEqual([null]);

        // 2. Simulate Pass 2 starting (attempt=2) and being killed mid-flight >20m ago (last_completed_at=NULL).
        yield* sql`UPDATE inventory.ingestion_source_day
          SET attempts = 2,
              last_started_at = ${now - STALE_IN_FLIGHT_TAKEOVER_MS - 1_000},
              last_completed_at = NULL,
              last_run_id = 'normal-pass-2-killed',
              last_error = NULL
          WHERE source = 'speedys' AND day = ${today}::date`;

        // 3. Pass 3 (normal cron, republish: false) takes over, resumes from cursor { page: 2 }, does NOT re-run page 1, and publishes!
        const pass3 = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "normal-pass-3-takeover",
          runner: twoChunkRunner(),
          progressStore: store,
          republish: false,
        });

        expect(pass3).toMatchObject({ status: "published", accepted: 2, observed: 2, yards: 1 });
        expect(seenCursors).toEqual([null, { page: 2 }]);

        const [afterNormal] = yield* listSourceDays(today);
        expect(afterNormal?.attempts).toBe(3);
        expect(afterNormal?.failedAttempts).toBe(0);
        expect(afterNormal?.published).toBe(true);
        expect(yield* publishedRunForDay("speedys", today)).toBe("normal-pass-3-takeover");

        // Wait 5ms so republish startedAt > normal publish committedAt.
        yield* Effect.sleep(5);

        // 4. Operator republish Pass A saves v2 checkpoint after chunk 1.
        const repubStartMs = Date.now();
        seenCursors.length = 0;

        const repubA = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "repub-pass-a",
          runner: twoChunkRunner(v3),
          deadlineMs: repubStartMs - 1,
          progressStore: store,
          republish: true,
        });

        expect(repubA.status).toBe("held");
        expect(seenCursors).toEqual([null]);

        // 5. Simulate Republish Pass B starting and being killed >20m ago on published=true row.
        yield* sql`UPDATE inventory.ingestion_source_day
          SET attempts = 5,
              last_started_at = ${Date.now() - STALE_IN_FLIGHT_TAKEOVER_MS - 1_000},
              last_completed_at = NULL,
              last_run_id = 'repub-pass-b-killed',
              last_error = NULL
          WHERE source = 'speedys' AND day = ${today}::date`;

        // Verify dueSources does NOT schedule normal cron on the dead republish row!
        const currentDays = yield* listSourceDays(today);
        expect(
          dueSources({
            days: currentDays,
            enabledSources: ["speedys"],
            pausedSources: new Set(),
            nowMs: Date.now(),
            republish: false,
          }),
        ).toEqual([]);
        expect(
          dueSources({
            days: currentDays,
            enabledSources: ["speedys"],
            pausedSources: new Set(),
            nowMs: Date.now(),
            republish: true,
          }),
        ).toEqual(["speedys"]);

        // 6. Operator republish Pass C takes over, resumes from cursor { page: 2 }, does NOT re-run page 1, and publishes 3 vehicles!
        const repubC = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "repub-pass-c-takeover",
          runner: twoChunkRunner(v3),
          progressStore: store,
          republish: true,
        });

        expect(repubC).toMatchObject({ status: "published", accepted: 3, observed: 3, yards: 1 });
        expect(seenCursors).toEqual([null, { page: 2 }]);

        const [afterRepub] = yield* listSourceDays(today);
        expect(afterRepub?.attempts).toBe(6);
        expect(afterRepub?.failedAttempts).toBe(0);
        expect(afterRepub?.published).toBe(true);
        expect(yield* publishedRunForDay("speedys", today)).toBe("repub-pass-c-takeover");
        expect((yield* previousSourceCensus("speedys")).runId).toBe("repub-pass-c-takeover");
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("taking over a republish killed mid-staging resumes from R2 streamed parts without re-crawling any chunks", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();
    const yesterday = new Date(now - DAY_MS).toISOString().slice(0, 10);

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const store = createMemoryCheckpointStore();
        const v1 = makeVehicle("1HGCM82633A000001", yesterday);
        const v2 = makeVehicle("1HGCM82633A000002", yesterday);
        const v3 = makeVehicle("1HGCM82633A000003", today);

        const singleChunk = (vehicles: readonly CensusVehicle[]) => ({
          runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> =>
            Effect.succeed({
              source: "speedys" as const,
              status: "complete" as const,
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: vehicles.length,
              processed: vehicles.length,
              duplicateVehicles: 0,
              rejected: 0,
              yards: [makeYard("main")],
              vehicles: [...vehicles],
              observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: "main" })),
              errors: [],
            }),
        });

        // 1. Publish run 1 earlier today.
        const r1 = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "initial-run-1",
          runner: singleChunk([v1, v2]),
          progressStore: store,
        });

        expect(r1.status).toBe("published");
        yield* Effect.sleep(5);

        // 2. Republish pass stages parts to Postgres and saves a deferred v2 manifest in R2.
        const deferred = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "repub-staged-run",
          runner: singleChunk([v1, v2, v3]),
          deadlineMs: Date.now() - 1,
          progressStore: store,
          republish: true,
        });

        expect(deferred.status).toBe("held");
        const savedManifest = store.checkpoints.get(`${today}:speedys`);
        expect(savedManifest?.version).toBe(2);
        expect(savedManifest?.pendingPublish?.runId).toBe("repub-staged-run");
        expect(store.parts.size).toBeGreaterThan(0);

        // 3. Simulate mid-staging crash: leave part 0 staged, drop metadata part, and set last_completed_at=NULL >20m ago.
        yield* sql`DELETE FROM inventory.source_census_part
          WHERE source = 'speedys' AND day = ${today}::date AND run_id = 'repub-staged-run' AND ordinal > 0`;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = ${Date.now() - STALE_IN_FLIGHT_TAKEOVER_MS - 1_000},
              last_completed_at = NULL,
              last_run_id = 'repub-staged-run',
              last_error = NULL
          WHERE source = 'speedys' AND day = ${today}::date`;

        if (savedManifest?.version === 2) {
          store.checkpoints.set(`${today}:speedys`, { ...savedManifest, staged: false });
        }

        // 4. Takeover republish must NOT call runChunk at all; it finishes staging from R2 parts and publishes!
        let chunkCalls = 0;

        const neverCrawlRunner = {
          runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> => {
            chunkCalls += 1;

            return Effect.die(new Error("Takeover should not re-crawl when R2 manifest exists"));
          },
        };

        const recovered = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "repub-takeover-finish",
          runner: neverCrawlRunner,
          progressStore: store,
          republish: true,
        });

        expect(chunkCalls).toBe(0);
        expect(recovered).toMatchObject({
          status: "published",
          accepted: 3,
          observed: 3,
          yards: 1,
        });
        expect(yield* publishedRunForDay("speedys", today)).toBe("repub-staged-run");

        const [finalRow] = yield* listSourceDays(today);
        expect(finalRow?.failedAttempts).toBe(0);
        expect(finalRow?.published).toBe(true);
        expect(finalRow?.lastCompletedAt).not.toBeNull();
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("hardDeadlineMs with an intact checkpoint resumes after 15s for 1st and 2nd aborts without incrementing failed_attempts, then fails normally on 3rd consecutive abort", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const store = createMemoryCheckpointStore();
        const v1 = makeVehicle("1HGCM82633A000001");

        store.checkpoints.set(`${today}:speedys`, {
          version: 2,
          source: "speedys",
          day: today,
          crawlStartedAt: now - 60_000,
          cursor: { page: 2 },
          pagesProcessed: 1,
          raw: 1,
          processed: 1,
          rejected: 0,
          reportedDuplicates: 0,
          yards: [makeYard("main")],
          vehicles: [v1],
          observed: [],
          streamedParts: [],
          vinYards: [],
        });

        const hangingRunner = {
          runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> => Effect.never,
        };

        // 1st consecutive hard-deadline abort: resumes after 15s, failed_attempts stays 0.
        const first = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "hung-run-1",
          runner: hangingRunner,
          hardDeadlineMs: Date.now() + 50,
          progressStore: store,
        });

        expect(first.status).toBe("held");
        const [afterFirst] = yield* listSourceDays(today);
        expect(afterFirst?.failedAttempts).toBe(0);
        expect(afterFirst?.lastError).toContain("hard deadline");
        expect(isCheckpointResumeError(afterFirst?.lastError ?? null)).toBe(true);
        expect(
          dueSources({
            days: afterFirst ? [afterFirst] : [],
            enabledSources: ["speedys"],
            pausedSources: new Set(),
            nowMs: (afterFirst?.lastCompletedAt ?? now) + CHECKPOINT_RESUME_DELAY_MS,
          }),
        ).toEqual(["speedys"]);

        // Advance timestamps past 15s resume delay (far less than 2h RETRY_DELAY_MS) and run 2nd abort.
        const resumeAt2 = Date.now() - CHECKPOINT_RESUME_DELAY_MS - 1_000;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = ${resumeAt2}, last_completed_at = ${resumeAt2}
          WHERE source = 'speedys' AND day = ${today}::date`;

        const second = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "hung-run-2",
          runner: hangingRunner,
          hardDeadlineMs: Date.now() + 50,
          progressStore: store,
        });

        expect(second.status).toBe("held");
        const [afterSecond] = yield* listSourceDays(today);
        expect(afterSecond?.attempts).toBe(2);
        expect(afterSecond?.failedAttempts).toBe(0);
        expect(isCheckpointResumeError(afterSecond?.lastError ?? null)).toBe(true);
        expect(
          dueSources({
            days: afterSecond ? [afterSecond] : [],
            enabledSources: ["speedys"],
            pausedSources: new Set(),
            nowMs: (afterSecond?.lastCompletedAt ?? now) + CHECKPOINT_RESUME_DELAY_MS,
          }),
        ).toEqual(["speedys"]);

        // 3rd consecutive hard-deadline abort hits the cap of 2: records a real failure with 2h backoff.
        const resumeAt3 = Date.now() - CHECKPOINT_RESUME_DELAY_MS - 1_000;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = ${resumeAt3}, last_completed_at = ${resumeAt3}
          WHERE source = 'speedys' AND day = ${today}::date`;

        const third = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "hung-run-3",
          runner: hangingRunner,
          hardDeadlineMs: Date.now() + 50,
          progressStore: store,
        });

        expect(third.status).toBe("held");
        const [afterThird] = yield* listSourceDays(today);
        expect(afterThird?.attempts).toBe(3);
        expect(afterThird?.failedAttempts).toBe(1);
        expect(isCheckpointResumeError(afterThird?.lastError ?? null)).toBe(false);
        expect(
          dueSources({
            days: afterThird ? [afterThird] : [],
            enabledSources: ["speedys"],
            pausedSources: new Set(),
            nowMs: (afterThird?.lastCompletedAt ?? now) + CHECKPOINT_RESUME_DELAY_MS,
          }),
        ).toEqual([]);
        expect(
          dueSources({
            days: afterThird ? [afterThird] : [],
            enabledSources: ["speedys"],
            pausedSources: new Set(),
            nowMs: (afterThird?.lastCompletedAt ?? now) + RETRY_DELAY_MS,
          }),
        ).toEqual(["speedys"]);
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("hardDeadlineMs with NO intact checkpoint fails immediately on 1st abort with failed_attempts=1 and 2h backoff", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const store = createMemoryCheckpointStore();

        const hangingRunner = {
          runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> => Effect.never,
        };

        const outcome = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "cold-hung-run-1",
          runner: hangingRunner,
          hardDeadlineMs: Date.now() + 50,
          progressStore: store,
        });

        expect(outcome.status).toBe("held");
        const [dayState] = yield* listSourceDays(today);
        expect(dayState?.failedAttempts).toBe(1);
        expect(isCheckpointResumeError(dayState?.lastError ?? null)).toBe(false);
        expect(
          dueSources({
            days: dayState ? [dayState] : [],
            enabledSources: ["speedys"],
            pausedSources: new Set(),
            nowMs: (dayState?.lastCompletedAt ?? now) + CHECKPOINT_RESUME_DELAY_MS,
          }),
        ).toEqual([]);
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("making chunk progress resets consecutiveHardDeadlines so a later hard-deadline abort resumes cleanly again", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const store = createMemoryCheckpointStore();
        const v1 = makeVehicle("1HGCM82633A000001");
        const v2 = makeVehicle("1HGCM82633A000002");

        // Pre-seed checkpoint already at consecutiveHardDeadlines = 2 (the cap).
        store.checkpoints.set(`${today}:speedys`, {
          version: 2,
          source: "speedys",
          day: today,
          crawlStartedAt: now - 60_000,
          cursor: { page: 2 },
          pagesProcessed: 1,
          raw: 1,
          processed: 1,
          rejected: 0,
          reportedDuplicates: 0,
          yards: [makeYard("main")],
          vehicles: [v1],
          observed: [],
          streamedParts: [],
          vinYards: [],
          consecutiveHardDeadlines: 2,
        });

        // Pass makes progress (1 chunk) and hits soft deadline -> resets consecutiveHardDeadlines.
        const progressRunner = {
          runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> =>
            Effect.succeed({
              source: "speedys" as const,
              status: "paused" as const,
              terminal: false,
              cursor: { page: 3 },
              pagesProcessed: 1,
              raw: 1,
              processed: 1,
              duplicateVehicles: 0,
              rejected: 0,
              yards: [makeYard("main")],
              vehicles: [v2],
              observedVins: [{ vin: v2.vin, locationCode: "main" }],
              errors: [],
            }),
        };

        const progressed = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "progress-run-1",
          runner: progressRunner,
          deadlineMs: Date.now() - 1,
          progressStore: store,
        });

        expect(progressed.status).toBe("held");
        expect(store.checkpoints.get(`${today}:speedys`)?.consecutiveHardDeadlines).toBeUndefined();

        // Now a subsequent hard-deadline abort starts fresh at 1/2 instead of failing!
        const resumeAt = Date.now() - CHECKPOINT_RESUME_DELAY_MS - 1_000;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = ${resumeAt}, last_completed_at = ${resumeAt}
          WHERE source = 'speedys' AND day = ${today}::date`;

        const hungAfterProgress = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "hung-after-progress",
          runner: { runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> => Effect.never },
          hardDeadlineMs: Date.now() + 50,
          progressStore: store,
        });

        expect(hungAfterProgress.status).toBe("held");
        const [dayState] = yield* listSourceDays(today);
        expect(dayState?.failedAttempts).toBe(0);
        expect(dayState?.lastError).toContain("hard deadline 1/2");
        expect(isCheckpointResumeError(dayState?.lastError ?? null)).toBe(true);
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });
});
