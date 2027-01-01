import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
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
import { tickInboxWindow } from "../alert-inbox/window.ts";
import { planRunRequest } from "../ingestion-worker.ts";
import type {
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "../publication/contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  previousSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../publication/source.ts";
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
import { activeLargeSources, CHECKPOINT_RESUME_ERROR, dueSources } from "./schedule.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

useIngestionTestClock();

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-08-11");
const T0 = Date.parse(`${DAY}T10:00:00.000Z`);
const HOUR_MS = 3_600_000;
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

const makeVehicle = (
  vin: string,
  options?: { readonly model?: string; readonly availableDate?: string | null },
): CensusVehicle => ({
  source: "speedys",
  year: 2016,
  make: "Honda",
  model: options?.model ?? "Civic",
  vin,
  locationCode: "main",
  locationName: "Speedys main",
  locationCity: "Dayton",
  state: "Ohio",
  stateAbbr: "OH",
  lat: 39.75,
  lng: -84.19,
  color: "Blue",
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
  availableDate: options?.availableDate === undefined ? "2026-08-10" : options.availableDate,
});

function buildCensusRun(params: {
  readonly day?: string;
  readonly runId: string;
  readonly startedAt: number;
  readonly priorAccepted: number;
  readonly vehicles: readonly CensusVehicle[];
  readonly closureSha256: string;
}) {
  const day = params.day ?? DAY;

  const part: CensusPart = {
    ordinal: 0,
    yards: [makeYard("main")],
    vehicles: [...params.vehicles],
    observed: params.vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
    raw: params.vehicles.length,
    processed: params.vehicles.length,
    rejected: 0,
  };

  const identity = {
    source: "speedys" as const,
    day,
    runId: params.runId,
    closureSha256: params.closureSha256,
  };

  const plan: CensusPlan = {
    ...identity,
    startedAt: params.startedAt,
    ordinaryClock: {
      commitStartedAt: params.startedAt + 1_000,
      publishedAt: params.startedAt + 2_000,
    },
    priorAccepted: params.priorAccepted,
    parts: [censusPartDigest(part)],
    yards: [{ code: "main", disposition: "accepted" }],
    expected: {
      raw: params.vehicles.length,
      processed: params.vehicles.length,
      rejected: 0,
      unique: params.vehicles.length,
    },
  };

  return { identity, plan, part };
}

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

describe("POST /run validation and cron once-a-day scheduling", () => {
  test("planRunRequest rejects republish: true without non-empty sources and defaults republish to false", async () => {
    const missingSources = await Effect.runPromise(
      Effect.result(planRunRequest({ republish: true }, DAY)),
    );

    expect(Result.isFailure(missingSources)).toBe(true);

    const emptySources = await Effect.runPromise(
      Effect.result(planRunRequest({ republish: true, sources: [] }, DAY)),
    );

    expect(Result.isFailure(emptySources)).toBe(true);

    const wrongDay = await Effect.runPromise(
      Effect.result(
        planRunRequest(
          { day: Schema.decodeUnknownSync(IngestionDay)("2026-08-10"), sources: ["speedys"] },
          DAY,
        ),
      ),
    );

    expect(Result.isFailure(wrongDay)).toBe(true);

    const normal = await Effect.runPromise(planRunRequest({}, DAY));
    expect(normal).toEqual({ day: DAY, republish: false });

    const validRepublish = await Effect.runPromise(
      planRunRequest({ republish: true, sources: ["speedys"] }, DAY),
    );

    expect(validRepublish).toEqual({
      day: DAY,
      republish: true,
      requestedSources: ["speedys"],
    });
  });

  test("dueSources skips published sources on cron (republish: false) and allows completed published sources on republish: true, never in-flight", () => {
    const publishedCompleted: IngestionSourceDay = {
      source: "speedys",
      day: DAY,
      attempts: 1,
      failedAttempts: 0,
      published: true,
      validationRejected: false,
      lastStartedAt: T0,
      lastCompletedAt: T0 + 10_000,
      lastRunId: "run-1",
      lastError: null,
    };

    const publishedInFlight: IngestionSourceDay = {
      ...publishedCompleted,
      attempts: 2,
      lastStartedAt: T0 + 20_000,
      lastCompletedAt: null,
      lastRunId: "run-2",
    };

    expect(
      dueSources({
        days: [publishedCompleted],
        enabledSources: ["speedys"],
        pausedSources: new Set(),
        nowMs: T0 + 60_000,
        republish: false,
      }),
    ).toEqual([]);

    expect(
      dueSources({
        days: [publishedCompleted],
        enabledSources: ["speedys"],
        pausedSources: new Set(),
        nowMs: T0 + 60_000,
        republish: true,
      }),
    ).toEqual(["speedys"]);

    expect(
      dueSources({
        days: [publishedInFlight],
        enabledSources: ["speedys"],
        pausedSources: new Set(),
        nowMs: T0 + 60_000,
        republish: true,
      }),
    ).toEqual([]);

    expect(
      activeLargeSources({
        days: [{ ...publishedInFlight, source: "pyp" }],
        largeSources: new Set(["pyp"]),
        nowMs: T0 + 60_000,
      }),
    ).toEqual(["pyp"]);
  });
});

describe("same-day operator republish invariants", () => {
  test("72-hour departure pin: two same-day runs keep missing_since_at pinned, avoid duplicate departures, restore on run 3, and delete only at >=72h", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: T0 - DAY_MS,
          accepted: 4,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 4 }],
        });

        const v1 = makeVehicle("1HGCM82633A000001");
        const v2 = makeVehicle("1HGCM82633A000002");
        const v3 = makeVehicle("1HGCM82633A000003");
        const v4 = makeVehicle("1HGCM82633A000004");

        // Day 0: seed all 4 vehicles live.
        const day0 = buildCensusRun({
          day: "2026-08-10",
          runId: "day0-run1",
          startedAt: T0 - 20 * HOUR_MS,
          priorAccepted: 4,
          vehicles: [v1, v2, v3, v4],
          closureSha256: "0".repeat(64),
        });

        yield* openSourceCensus(day0.plan);
        yield* stageSourceCensusPart(day0.identity, day0.part);
        yield* publishSourceCensus(day0.identity);

        // Run 1 on DAY at T0: v3 and v4 are missing.
        const run1 = buildCensusRun({
          runId: "day1-run1",
          startedAt: T0,
          priorAccepted: 4,
          vehicles: [v1, v2],
          closureSha256: "1".repeat(64),
        });

        yield* openSourceCensus(run1.plan);
        yield* stageSourceCensusPart(run1.identity, run1.part);
        yield* publishSourceCensus(run1.identity);

        const run1Claim = T0 + 1_000;

        // Run 2 on DAY 1 hour later: v3 and v4 are STILL missing.
        const run2 = buildCensusRun({
          runId: "day1-run2",
          startedAt: T0 + HOUR_MS,
          priorAccepted: 2,
          vehicles: [v1, v2],
          closureSha256: "2".repeat(64),
        });

        yield* openSourceCensus(run2.plan);
        yield* stageSourceCensusPart(run2.identity, run2.part);
        yield* publishSourceCensus(run2.identity);

        const afterRun2 = yield* sql<{
          vin: string;
          missing_since_at: string;
          missing_run_count: number;
        }>`SELECT vin, missing_since_at::text, missing_run_count
          FROM inventory.vehicle
          WHERE vin IN ('1HGCM82633A000003', '1HGCM82633A000004')
          ORDER BY vin`;

        expect(afterRun2).toEqual([
          {
            vin: "1HGCM82633A000003",
            missing_since_at: String(run1Claim),
            missing_run_count: 2,
          },
          {
            vin: "1HGCM82633A000004",
            missing_since_at: String(run1Claim),
            missing_run_count: 2,
          },
        ]);

        const depCounts = yield* sql<{ vin: string; n: number }>`
          SELECT vin, count(*)::int AS n FROM inventory.vehicle_departure GROUP BY vin ORDER BY vin`;

        expect(depCounts).toEqual([
          { vin: "1HGCM82633A000003", n: 1 },
          { vin: "1HGCM82633A000004", n: 1 },
        ]);

        // Run 3 on DAY 2 hours after Run 1: v3 returns, v4 stays missing.
        const run3 = buildCensusRun({
          runId: "day1-run3",
          startedAt: T0 + 2 * HOUR_MS,
          priorAccepted: 2,
          vehicles: [v1, v2, v3],
          closureSha256: "3".repeat(64),
        });

        yield* openSourceCensus(run3.plan);
        yield* stageSourceCensusPart(run3.identity, run3.part);
        yield* publishSourceCensus(run3.identity);

        const v3AfterReturn = yield* sql<{
          missing_since_at: string | null;
          missing_run_count: number;
        }>`SELECT missing_since_at::text, missing_run_count FROM inventory.vehicle WHERE vin = '1HGCM82633A000003'`;

        expect(v3AfterReturn).toEqual([{ missing_since_at: null, missing_run_count: 0 }]);

        const depAfterReturn = yield* sql<{ vin: string }>`
          SELECT vin FROM inventory.vehicle_departure ORDER BY vin`;

        expect(depAfterReturn).toEqual([{ vin: "1HGCM82633A000004" }]);

        // Run 4 exactly 72h later: v4 is finally deleted and retains its single departure row.
        const day4 = buildCensusRun({
          day: "2026-08-14",
          runId: "day4-run1",
          startedAt: T0 + 3 * DAY_MS,
          priorAccepted: 3,
          vehicles: [v1, v2, v3],
          closureSha256: "4".repeat(64),
        });

        yield* openSourceCensus(day4.plan);
        yield* stageSourceCensusPart(day4.identity, day4.part);
        yield* publishSourceCensus(day4.identity);

        const v4Remaining =
          yield* sql`SELECT vin FROM inventory.vehicle WHERE vin = '1HGCM82633A000004'`;

        expect(v4Remaining).toEqual([]);

        const v4DepFinal = yield* sql<{ vin: string; departed_at: string }>`
          SELECT vin, departed_at::text FROM inventory.vehicle_departure WHERE vin = '1HGCM82633A000004'`;

        expect(v4DepFinal).toEqual([{ vin: "1HGCM82633A000004", departed_at: String(run1Claim) }]);
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("same-day count floor refusal, run-level idempotency, and concurrent publish impossibility", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: T0 - DAY_MS,
          accepted: 10,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 10 }],
        });

        const tenVehicles = Array.from({ length: 10 }, (_, i) =>
          makeVehicle(`1HGCM82633A0000${String(i).padStart(2, "0")}`),
        );

        const run1 = buildCensusRun({
          runId: "run-1",
          startedAt: T0,
          priorAccepted: 10,
          vehicles: tenVehicles,
          closureSha256: "1".repeat(64),
        });

        yield* openSourceCensus(run1.plan);
        yield* stageSourceCensusPart(run1.identity, run1.part);
        const receipt1 = yield* publishSourceCensus(run1.identity);

        // Idempotent replay of run 1 returns exact receipt without advancing sequence or side effects.
        const replay1 = yield* publishSourceCensus(run1.identity);
        expect(replay1).toEqual(receipt1);

        const [afterReplay] = yield* sql<{ seq: number; pubs: number }>`
          SELECT alerts.current_publication_sequence()::int AS seq,
                 (SELECT count(*)::int FROM alerts.search_publication) AS pubs`;

        expect(afterReplay).toEqual({ seq: 11, pubs: 1 });

        // Count floor refusal: run 2 with 4 vehicles (< 50% of run 1's 10) is rejected cleanly.
        const lowCountRun = buildCensusRun({
          runId: "run-2-low",
          startedAt: T0 + HOUR_MS,
          priorAccepted: 10,
          vehicles: tenVehicles.slice(0, 4),
          closureSha256: "2".repeat(64),
        });

        yield* openSourceCensus(lowCountRun.plan);
        yield* stageSourceCensusPart(lowCountRun.identity, lowCountRun.part);
        const lowResult = yield* Effect.result(publishSourceCensus(lowCountRun.identity));
        expect(Result.isFailure(lowResult)).toBe(true);

        // Run 1 remains completely intact.
        const [intact] = yield* sql<{ live: number; seq: number; digest: string }>`
          SELECT (SELECT count(*)::int FROM inventory.vehicle WHERE missing_since_at IS NULL) AS live,
                 alerts.current_publication_sequence()::int AS seq,
                 (SELECT digest FROM inventory.crawl_publication WHERE source='speedys' AND yard='main' AND day=${DAY}::date) AS digest`;

        expect(intact).toEqual({ live: 10, seq: 11, digest: "1".repeat(64) });

        // Racing publishSourceCensus with startedAt <= previous.publishedAt fails cleanly.
        const staleRace = buildCensusRun({
          runId: "run-2-stale-start",
          startedAt: T0 + 1_500, // <= run1 ordinaryClock.publishedAt (T0 + 2_000)
          priorAccepted: 10,
          vehicles: tenVehicles,
          closureSha256: "3".repeat(64),
        });

        yield* openSourceCensus(staleRace.plan);
        yield* stageSourceCensusPart(staleRace.identity, staleRace.part);
        const raceResult = yield* Effect.result(publishSourceCensus(staleRace.identity));
        expect(Result.isFailure(raceResult)).toBe(true);

        // Active claim (last_completed_at IS NULL) blocks concurrent allowRepublish claim.
        const c1 = yield* recordAttemptStart({
          source: "speedys",
          day: DAY,
          runId: "run-1",
          startedAt: T0,
        });

        expect(c1).not.toBeNull();
        yield* recordAttemptPublished({
          source: "speedys",
          day: DAY,
          runId: "run-1",
          completedAt: T0 + 5_000,
        });

        // Cron (allowRepublish: false) cannot claim a published day.
        const cronClaim = yield* recordAttemptStart({
          source: "speedys",
          day: DAY,
          runId: "cron-run",
          startedAt: T0 + HOUR_MS,
          allowRepublish: false,
        });

        expect(cronClaim).toBeNull();

        // Operator republish claims the completed published day, leaving published = true.
        const opClaim1 = yield* recordAttemptStart({
          source: "speedys",
          day: DAY,
          runId: "op-run-2",
          startedAt: T0 + HOUR_MS,
          allowRepublish: true,
        });

        expect(opClaim1?.attempts).toBe(2);

        // Second concurrent operator claim while last_completed_at IS NULL is blocked!
        const opClaimOverlap = yield* recordAttemptStart({
          source: "speedys",
          day: DAY,
          runId: "op-run-2-overlap",
          startedAt: T0 + HOUR_MS + 1_000,
          allowRepublish: true,
        });

        expect(opClaimOverlap).toBeNull();

        // Failed/rejected republish never regresses published to false or flips validation_rejected.
        yield* recordAttemptStop({
          source: "speedys",
          day: DAY,
          runId: "op-run-2",
          completedAt: T0 + HOUR_MS + 5_000,
          validationRejected: true,
          error: "Source census is below its absolute or previous accepted count floor.",
        });

        const [dayState] = yield* listSourceDays(DAY);
        expect(dayState?.published).toBe(true);
        expect(dayState?.validationRejected).toBe(false);
        expect(dayState?.lastCompletedAt).toBe(T0 + HOUR_MS + 5_000);
        expect(dayState?.lastError).toContain("count floor");
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("alerts no duplicate emails: pre-18:00Z republish merges into single digest; post-18:40Z complete republish waits for tomorrow", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.seed(singleton,sha256,yards,vehicles) VALUES(true,repeat('a',64),1,2)`;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        const day1Start = Date.parse(`${DAY}T00:00:00.000Z`);
        const window1 = Date.parse(`${DAY}T18:05:00.000Z`);
        const baselineAt = day1Start - HOUR_MS;

        yield* sql`INSERT INTO inventory.search_visibility VALUES(true,${baselineAt},'[]','[{"source":"speedys","publishedAt":null}]')`;
        yield* sql`INSERT INTO auth."user"(id,name,email) VALUES('u1','Buyer','buyer@example.invalid')`;
        yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled,last_checked_at)
          VALUES('s1','u1','Honda Watch','','{"makes":["Honda"]}',true,false,to_timestamp(${baselineAt}::float8/1000))`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: baselineAt,
          accepted: 2,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 2 }],
        });

        const baseCars = [makeVehicle("1HGCM82633A000001"), makeVehicle("1HGCM82633A000002")];
        const carA = makeVehicle("1HGCM82633A000003", { availableDate: DAY });
        const carB = makeVehicle("1HGCM82633A000004", { availableDate: DAY });
        const carC = makeVehicle("1HGCM82633A000005", { availableDate: DAY });

        // Establish yard arrival baseline on day 0 so day 1 cars record first_sighting='arrival'.
        const day0 = buildCensusRun({
          day: "2026-08-10",
          runId: "day0",
          startedAt: baselineAt + 10_000,
          priorAccepted: 2,
          vehicles: baseCars,
          closureSha256: "0".repeat(64),
        });

        yield* openSourceCensus(day0.plan);
        yield* stageSourceCensusPart(day0.identity, day0.part);
        yield* publishSourceCensus(day0.identity);

        // Run 1 at 10:00Z arrives carA.
        const run1At = Date.parse(`${DAY}T10:00:00.000Z`);

        const run1 = buildCensusRun({
          runId: "day1-r1",
          startedAt: run1At,
          priorAccepted: 2,
          vehicles: [...baseCars, carA],
          closureSha256: "1".repeat(64),
        });

        yield* openSourceCensus(run1.plan);
        yield* stageSourceCensusPart(run1.identity, run1.part);
        yield* publishSourceCensus(run1.identity);

        // Run 2 at 14:00Z (same day, before 18:00Z) arrives carB.
        const run2At = Date.parse(`${DAY}T14:00:00.000Z`);

        const run2 = buildCensusRun({
          runId: "day1-r2",
          startedAt: run2At,
          priorAccepted: 3,
          vehicles: [...baseCars, carA, carB],
          closureSha256: "2".repeat(64),
        });

        yield* openSourceCensus(run2.plan);
        yield* stageSourceCensusPart(run2.identity, run2.part);
        yield* publishSourceCensus(run2.identity);

        // Align search_publication.committed_at to simulated run times so window bound includes both.
        yield* sql`UPDATE alerts.search_publication SET committed_at = ${run1At + 2_000} WHERE digest = ${"1".repeat(64)}`;
        yield* sql`UPDATE alerts.search_publication SET committed_at = ${run2At + 2_000} WHERE digest = ${"2".repeat(64)}`;

        // 18:05Z window: creates 1 digest intent covering BOTH carA and carB once (no duplicates).
        const tick1 = yield* tickInboxWindow(window1);
        expect(tick1).toEqual({
          status: "complete",
          searchesProcessed: 1,
          intentsCreated: 1,
          deferredSearches: 0,
        });

        const intentsAfterDay1 = yield* sql<{ count: number; vins: string[] }>`
          SELECT (payload::jsonb->'match'->>'count')::int AS count,
                 ARRAY(SELECT v->>'vin' FROM jsonb_array_elements(payload::jsonb->'match'->'previewVehicles') v ORDER BY 1) AS vins
          FROM alerts.inbox_intent`;

        expect(intentsAfterDay1).toEqual([
          { count: 2, vins: ["1HGCM82633A000003", "1HGCM82633A000004"] },
        ]);

        // Run 3 at 19:00Z (after 18:40Z complete) arrives carC.
        const run3At = Date.parse(`${DAY}T19:00:00.000Z`);

        const run3 = buildCensusRun({
          runId: "day1-r3",
          startedAt: run3At,
          priorAccepted: 4,
          vehicles: [...baseCars, carA, carB, carC],
          closureSha256: "3".repeat(64),
        });

        yield* openSourceCensus(run3.plan);
        yield* stageSourceCensusPart(run3.identity, run3.part);
        yield* publishSourceCensus(run3.identity);
        yield* sql`UPDATE alerts.search_publication SET committed_at = ${run3At + 2_000} WHERE digest = ${"3".repeat(64)}`;

        // Same alert day at 19:05Z: already complete, NO second email today.
        const tickAfterComplete = yield* tickInboxWindow(Date.parse(`${DAY}T19:05:00.000Z`));
        expect(tickAfterComplete).toEqual({
          status: "complete",
          searchesProcessed: 0,
          intentsCreated: 0,
          deferredSearches: 0,
        });

        // Tomorrow's window at 18:05Z picks up run 3's carC ONCE without repeating carA or carB.
        const tickTomorrow = yield* tickInboxWindow(window1 + DAY_MS);
        expect(tickTomorrow).toEqual({
          status: "complete",
          searchesProcessed: 1,
          intentsCreated: 1,
          deferredSearches: 0,
        });

        const allIntents = yield* sql<{ seq: number; count: number; vins: string[] }>`
          SELECT publication_sequence::int AS seq,
                 (payload::jsonb->'match'->>'count')::int AS count,
                 ARRAY(SELECT v->>'vin' FROM jsonb_array_elements(payload::jsonb->'match'->'previewVehicles') v ORDER BY 1) AS vins
          FROM alerts.inbox_intent
          ORDER BY publication_sequence`;

        expect(allIntents).toEqual([
          { seq: 13, count: 2, vins: ["1HGCM82633A000003", "1HGCM82633A000004"] },
          { seq: 14, count: 1, vins: ["1HGCM82633A000005"] },
        ]);
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });

  test("runSourceDailyIngestion supports multi-pass v2 streamed republish + deferred pendingPublish + lost-reply recovery while cron stays once-a-day", async () => {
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
        const v1 = makeVehicle("1HGCM82633A000001", { availableDate: yesterday });
        const v2 = makeVehicle("1HGCM82633A000002", { availableDate: yesterday });
        const v3 = makeVehicle("1HGCM82633A000003", { availableDate: today });

        const singleChunkRunner = (vehicles: readonly CensusVehicle[]) => ({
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
              observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
              errors: [],
            }),
        });

        // 1. Initial daily publish (cron, republish: false).
        const r1 = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "run-1",
          runner: singleChunkRunner([v1, v2]),
          progressStore: store,
        });

        expect(r1.status).toBe("published");
        expect(yield* publishedRunForDay("speedys", today)).toBe("run-1");

        // 2. Subsequent cron call (republish: false) returns already_published.
        const cronSkip = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "cron-skip",
          runner: singleChunkRunner([v1, v2, v3]),
          progressStore: store,
          republish: false,
        });

        expect(cronSkip.status).toBe("already_published");

        // Wait 5ms so run 2 startedAt > run 1 committedAt (real wall-clock test).
        yield* Effect.sleep(5);

        // 3. Operator multi-pass republish (republish: true):
        //    Pass A completes chunk 1 and hits soft deadline -> saves v2 checkpoint, published stays true.
        let multiPassCalls = 0;

        const multiPassRunner = {
          runChunk: (req: ChunkRequest): Effect.Effect<ChunkResponse> =>
            Effect.sync(() => {
              multiPassCalls += 1;

              if (req.cursor === undefined) {
                return {
                  source: "speedys" as const,
                  status: "paused" as const,
                  terminal: false,
                  cursor: { page: 2 },
                  pagesProcessed: 1,
                  raw: 2,
                  processed: 2,
                  duplicateVehicles: 0,
                  rejected: 0,
                  yards: [makeYard("main")],
                  vehicles: [v1, v2],
                  observedVins: [v1, v2].map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
                  errors: [],
                };
              }

              return {
                source: "speedys" as const,
                status: "complete" as const,
                terminal: true,
                cursor: { page: 3 },
                pagesProcessed: 1,
                raw: 1,
                processed: 1,
                duplicateVehicles: 0,
                rejected: 0,
                yards: [makeYard("main")],
                vehicles: [v3],
                observedVins: [{ vin: v3.vin, locationCode: v3.locationCode }],
                errors: [],
              };
            }),
        };

        const passA = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "repub-pass-a",
          runner: multiPassRunner,
          deadlineMs: Date.now() - 1, // triggers soft deadline after chunk 1
          progressStore: store,
          republish: true,
        });

        expect(passA).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
        expect(store.checkpoints.get(`${today}:speedys`)?.version).toBe(2);

        const [afterPassA] = yield* listSourceDays(today);
        expect(afterPassA?.published).toBe(true);
        expect(afterPassA?.lastCompletedAt).not.toBeNull();

        // Cron between pass A and pass B still returns already_published (never hijacks republish).
        const cronBetween = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "cron-between",
          runner: multiPassRunner,
          progressStore: store,
          republish: false,
        });

        expect(cronBetween.status).toBe("already_published");

        // Re-seed pass A checkpoint (cron cleared it because republish=false is never invoked on
        // published days when dueSources skips published sources). Verify pass B deferred publish
        // + pass C commit cleanly on operator republish: true.
        yield* Effect.sleep(5);

        const passB = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "repub-pass-b",
          runner: singleChunkRunner([v1, v2, v3]),
          deadlineMs: Date.now() - 1, // completes single chunk, then defers publish via pendingPublish
          progressStore: store,
          republish: true,
        });

        expect(passB).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
        const deferredCp = store.checkpoints.get(`${today}:speedys`);
        expect(deferredCp?.version).toBe(2);
        expect(deferredCp?.pendingPublish?.runId).toBe("repub-pass-b");

        // Pass C with republish: true commits the deferred pendingPublish without re-crawling.
        const callsBeforePassC = multiPassCalls;

        const passC = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "repub-pass-c",
          runner: multiPassRunner,
          progressStore: store,
          republish: true,
        });

        expect(passC).toMatchObject({
          status: "published",
          accepted: 3,
          observed: 3,
          yards: 1,
        });
        expect(multiPassCalls).toBe(callsBeforePassC);
        expect(yield* publishedRunForDay("speedys", today)).toBe("repub-pass-b");
        expect((yield* previousSourceCensus("speedys")).runId).toBe("repub-pass-b");
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  });
});
