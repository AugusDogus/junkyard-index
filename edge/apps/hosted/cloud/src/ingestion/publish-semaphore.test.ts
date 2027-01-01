import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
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
import { runDuePass } from "../ingestion-worker.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { publishSourceCensus, seedSourceCensusBaseline } from "../publication/source.ts";
import {
  runSourceDailyIngestion,
  type ProgressCheckpointStore,
  type YardDropGuardStore,
} from "./census-driver.ts";
import {
  IngestionDay,
  type ChunkRequest,
  type ChunkResponse,
  type SourceRunOutcome,
} from "./contracts.ts";
import { listSourceDays, publishedRunForDay } from "./day-store.ts";
import type {
  ProgressCheckpoint,
  StreamedPartReadResult,
  YardDropFlagEntry,
} from "./handoff-store.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";
import { CHECKPOINT_RESUME_ERROR } from "./schedule.ts";

useIngestionTestClock();

const CLOUD_ROOT = resolve(import.meta.dirname, "../..");
const PUBLISH_LOCK_MODULE = resolve(import.meta.dirname, "./publish-lock.ts");
const DAY_MS = 86_400_000;

const ALS_CROSS_REQUEST_ERROR =
  "Cannot call this AsyncLocalStorage bound function outside of the request in which it was created.";

function resolveWorkerdBinary(): string {
  const cloudRequire = createRequire(join(CLOUD_ROOT, "package.json"));
  const alchemyRequire = createRequire(cloudRequire.resolve("alchemy/Cloudflare/Workers"));

  const runtimeRequire = createRequire(
    alchemyRequire.resolve("@alchemy.run/cloudflare-runtime/package.json"),
  );

  return runtimeRequire.resolve("workerd/bin/workerd");
}

const makeYard = (source: "speedys" | "spartan" = "speedys", code = "main"): CensusYard => ({
  source,
  code,
  name: `${source} ${code}`,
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
  source: "speedys" | "spartan" = "speedys",
  availableDate = "2026-08-11",
): CensusVehicle => ({
  source,
  year: 2018,
  make: "Honda",
  model: "Civic",
  vin,
  locationCode: "main",
  locationName: `${source} main`,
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

function createMemoryCheckpointStore(options?: { readonly streamed?: boolean }) {
  const checkpoints = new Map<string, ProgressCheckpoint>();
  const parts = new Map<string, readonly CensusVehicle[]>();

  const base: ProgressCheckpointStore = {
    load: (day, source) =>
      Effect.sync(() => {
        const found = checkpoints.get(`${day}:${source}`);

        return found
          ? ({ status: "found", checkpoint: found } as const)
          : ({ status: "missing" } as const);
      }),
    save: (checkpoint) =>
      Effect.sync(() => {
        checkpoints.set(`${checkpoint.day}:${checkpoint.source}`, checkpoint);

        return true;
      }),
    clear: (day, source, clearOptions) =>
      Effect.sync(() => {
        checkpoints.delete(`${day}:${source}`);

        if (!clearOptions?.keepParts) {
          for (const key of clearOptions?.extraPartKeys ?? []) parts.delete(key);
        }
      }),
  };

  const store: ProgressCheckpointStore = options?.streamed
    ? {
        ...base,
        writePart: (key, vehicles) =>
          Effect.sync(() => {
            parts.set(key, [...vehicles]);
          }),
        readPart: (key): Effect.Effect<StreamedPartReadResult> =>
          Effect.sync(() => {
            const found = parts.get(key);

            return found
              ? ({ status: "found", vehicles: found } as const)
              : ({ status: "missing" } as const);
          }),
        deleteParts: (keys) =>
          Effect.sync(() => {
            for (const key of keys) parts.delete(key);
          }),
      }
    : base;

  return { store, checkpoints, parts };
}

interface RecordedStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

function instrumentPglite(
  client: PgliteClient.PgliteClient,
  options: {
    readonly failLockTableWith55P03?: () => boolean;
    readonly onStatement?: (stmt: RecordedStatement) => void;
  },
) {
  const originalQuery = client.pglite.query.bind(client.pglite);

  client.pglite.query = (query, params, queryOptions) => {
    options.onStatement?.({ sql: query, params: params ?? [] });

    if (
      query.includes("LOCK TABLE") &&
      query.includes("SHARE ROW EXCLUSIVE MODE") &&
      options.failLockTableWith55P03?.()
    ) {
      return Promise.reject(
        Object.assign(new Error("canceling statement due to lock timeout"), {
          code: "55P03",
        }),
      );
    }

    return originalQuery(query, params, queryOptions);
  };
}

function makePassDeps(database: Layer.Layer<SqlClient.SqlClient, SqlError>) {
  const { store } = createMemoryCheckpointStore();

  return {
    database,
    callHttpWorker: () =>
      Effect.succeed({ status: 200, text: "{}", runnerLabel: "HTTP worker" as const }),
    callContainer: () => Effect.succeed({ status: 200, text: "{}" }),
    stopContainer: () => Effect.void,
    saveHandoff: () => Effect.void,
    saveDiagnostics: () => Effect.void,
    saveTerminalCursor: () => Effect.succeed(true),
    loadPreviousCursor: () => Effect.succeed({ status: "missing" } as const),
    progressStoreForSource: () => store,
    checkpointStateStore: {
      load: () => Effect.succeed({ status: "missing" } as const),
      save: () => Effect.void,
      delete: () => Effect.void,
    },
    kernelUsageStore: {
      load: () => Effect.succeed({ status: "missing" } as const),
      merge: () => Effect.void,
      reserve: () => Effect.void,
    },
    autorecyclerOrgGeoStore: {
      load: () => Effect.succeed([]),
      merge: () => Effect.void,
    },
    weberbrothersDetailCacheStore: {
      load: () => Effect.succeed({ status: "missing" } as const),
      merge: () => Effect.void,
    },
    yardDropGuardStore: {
      load: () => Effect.succeed({}),
      save: () => Effect.void,
    } satisfies YardDropGuardStore,
    loadUrgiisCensusSeeds: () => Effect.succeed({}),
    reportProviderStatus: () => Effect.void,
    checkDrain: () => Effect.succeed(false),
  };
}

describe("workerd AsyncLocalStorage isolation for publishSemaphore", () => {
  test("real workerd reproduces ALS crash with isolate-scoped Semaphore and succeeds with per-pass createPassPublishLock", async () => {
    const workerdBin = resolveWorkerdBinary();
    const effectEntry = createRequire(join(CLOUD_ROOT, "package.json")).resolve("effect");
    const scratch = mkdtempSync(join(tmpdir(), "jyi-workerd-semaphore-"));

    try {
      const targetEntry = join(scratch, "target-entry.ts");

      writeFileSync(
        targetEntry,
        `
import { AsyncLocalStorage } from "node:async_hooks";
import { Cause, Duration, Effect, Layer, Semaphore, Tracer } from ${JSON.stringify(effectEntry)};
import { createPassPublishLock } from ${JSON.stringify(PUBLISH_LOCK_MODULE)};

// Mirror Alchemy's CloudflareTracer: each incoming Worker invocation captures
// AsyncLocalStorage.snapshot() and evaluates every Effect step inside that
// request's bound snapshot.
const perRequestTracerLayer = Layer.effect(
  Tracer.Tracer,
  Effect.sync(() => {
    const invocationContext = AsyncLocalStorage.snapshot();
    return Tracer.make({
      span(options) {
        return new Tracer.NativeSpan(options);
      },
      context(primitive, fiber) {
        return invocationContext(() => primitive["~effect/Effect/evaluate"](fiber));
      },
    });
  }),
);

// Buggy pattern: one Semaphore allocated at Worker isolate scope and shared
// across overlapping requests.
const isolateSharedSemaphore = Semaphore.makeUnsafe(1);

let firstHolding: (() => void) | null = null;
const firstHoldingPromise = new Promise<void>((resolve) => {
  firstHolding = resolve;
});

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const mode = url.searchParams.get("mode");
    const role = url.searchParams.get("role");

    if (mode === "shared") {
      const program =
        role === "holder"
          ? isolateSharedSemaphore.withPermit(
              Effect.gen(function* () {
                firstHolding?.();
                yield* Effect.sleep(Duration.millis(40));
                return "holder-done";
              }),
            )
          : Effect.gen(function* () {
              yield* Effect.promise(() => firstHoldingPromise);
              return yield* isolateSharedSemaphore.withPermit(
                Effect.succeed("waiter-done"),
              );
            });

      const exit = await Effect.runPromiseExit(
        program.pipe(
          Effect.timeoutOption(Duration.millis(300)),
          Effect.provide(perRequestTracerLayer),
        ),
      );

      if (exit._tag === "Failure") {
        return Response.json(
          { ok: false, error: Cause.pretty(exit.cause) },
          { status: 500 },
        );
      }

      if (exit.value._tag === "None") {
        return Response.json(
          { ok: false, error: "timed-out-orphaned-waiter" },
          { status: 504 },
        );
      }

      return Response.json({ ok: true, value: exit.value.value });
    }

    if (mode === "per-pass") {
      // Production fix: fresh per-pass Semaphore created inside each pass invocation.
      const withPublishLock = createPassPublishLock();
      let active = 0;
      let maxConcurrent = 0;

      const lane = (label: string, holdMs: number) =>
        withPublishLock(
          Effect.acquireUseRelease(
            Effect.sync(() => {
              active += 1;
              if (active > maxConcurrent) maxConcurrent = active;
            }),
            () => Effect.sleep(Duration.millis(holdMs)).pipe(Effect.as(label)),
            () =>
              Effect.sync(() => {
                active -= 1;
              }),
          ),
        );

      const holdMs = role === "holder" ? 40 : 10;
      const results = await Effect.runPromise(
        Effect.all([lane("lane-1", holdMs), lane("lane-2", holdMs)], {
          concurrency: 2,
        }).pipe(Effect.provide(perRequestTracerLayer)),
      );

      return Response.json({ ok: true, results, maxConcurrent });
    }

    return new Response("unknown mode", { status: 400 });
  },
};
`,
      );

      const built = await Bun.build({
        entrypoints: [targetEntry],
        outdir: scratch,
        naming: "target.js",
        target: "node",
        format: "esm",
        external: ["node:async_hooks"],
      });

      expect(built.success).toBe(true);

      // Judge 1: prove isolate-scoped Semaphore triggers the exact workerd ALS crash
      // and permanently orphans the waiting request's fiber.
      writeFileSync(
        join(scratch, "judge-shared.js"),
        `
export default {
  async test(_ctrl, env) {
    const [holderResp, waiterResp] = await Promise.all([
      env.TARGET.fetch("http://target/?mode=shared&role=holder"),
      env.TARGET.fetch("http://target/?mode=shared&role=waiter"),
    ]);
    const holderBody = await holderResp.json();
    const waiterBody = await waiterResp.json();

    if (!holderBody.ok || holderBody.value !== "holder-done") {
      throw new Error("Expected holder to complete, got " + JSON.stringify(holderBody));
    }
    if (waiterBody.ok !== false || waiterBody.error !== "timed-out-orphaned-waiter") {
      throw new Error("Expected waiter to be orphaned after ALS throw, got " + JSON.stringify(waiterBody));
    }
  },
};
`,
      );

      // Judge 2: prove overlapping requests using createPassPublishLock succeed
      // with zero ALS errors while serializing concurrent lanes inside each pass.
      writeFileSync(
        join(scratch, "judge-per-pass.js"),
        `
export default {
  async test(_ctrl, env) {
    const [perPassA, perPassB] = await Promise.all([
      env.TARGET.fetch("http://target/?mode=per-pass&role=holder").then((r) => r.json()),
      env.TARGET.fetch("http://target/?mode=per-pass&role=waiter").then((r) => r.json()),
    ]);

    if (!perPassA.ok || !perPassB.ok) {
      throw new Error(
        "Expected per-pass Semaphores to succeed, got A=" +
          JSON.stringify(perPassA) +
          " B=" +
          JSON.stringify(perPassB),
      );
    }

    if (perPassA.maxConcurrent !== 1 || perPassB.maxConcurrent !== 1) {
      throw new Error(
        "Expected in-pass lanes to serialize (maxConcurrent === 1), got A=" +
          JSON.stringify(perPassA) +
          " B=" +
          JSON.stringify(perPassB),
      );
    }
  },
};
`,
      );

      const writeCapnp = (judgeFile: string) =>
        writeFileSync(
          join(scratch, "worker.capnp"),
          `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  services = [
    (
      name = "target",
      worker = (
        compatibilityDate = "2026-09-08",
        compatibilityFlags = ["nodejs_compat"],
        globalOutbound = "deny",
        modules = [(name = "target.js", esModule = embed "target.js")],
      )
    ),
    (
      name = "judge",
      worker = (
        compatibilityDate = "2026-09-08",
        compatibilityFlags = ["nodejs_compat"],
        globalOutbound = "deny",
        modules = [(name = "${judgeFile}", esModule = embed "${judgeFile}")],
        bindings = [(name = "TARGET", service = "target")],
      )
    ),
    (name = "deny", network = (allow = [])),
  ]
);
`,
        );

      // 1. Run shared-semaphore reproduction in real workerd.
      writeCapnp("judge-shared.js");

      const sharedRun = spawnSync(workerdBin, ["test", "--experimental", "worker.capnp", "judge"], {
        cwd: scratch,
        encoding: "utf8",
        timeout: 30_000,
      });

      expect(sharedRun.status).toBe(0);
      expect(sharedRun.stderr).toContain(ALS_CROSS_REQUEST_ERROR);

      // 2. Run per-pass semaphore verification in real workerd.
      writeCapnp("judge-per-pass.js");

      const perPassRun = spawnSync(
        workerdBin,
        ["test", "--experimental", "worker.capnp", "judge"],
        {
          cwd: scratch,
          encoding: "utf8",
          timeout: 30_000,
        },
      );

      if (perPassRun.status !== 0) {
        throw new Error(
          `workerd per-pass test failed (status=${String(perPassRun.status)}):\nSTDOUT:\n${perPassRun.stdout}\nSTDERR:\n${perPassRun.stderr}`,
        );
      }

      expect(perPassRun.status).toBe(0);
      expect(perPassRun.stderr).not.toContain(ALS_CROSS_REQUEST_ERROR);
      expect(perPassRun.stderr).not.toContain("uncaught exception");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("runDuePass per-pass publishSemaphore isolation and in-pass serialization", () => {
  test("overlapping runDuePass invocations do not share a publishSemaphore, while concurrent lanes within one pass still serialize", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();
    const dbLayer = PgliteClient.layer();

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "speedys,spartan",
      }),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;

        const sharedDb = Layer.succeed(SqlClient.SqlClient, sql);
        const deps = makePassDeps(sharedDb);

        // Part A: Two overlapping runDuePass invocations must NOT share a semaphore.
        const passAInLock = yield* Deferred.make<void>();
        const releasePassA = yield* Deferred.make<void>();
        let passBFinishedWhilePassAHeldLock = false;

        const stubRunSourceOverlap = (
          runParams: Parameters<typeof runSourceDailyIngestion>[0],
        ): ReturnType<typeof runSourceDailyIngestion> => {
          const lock = runParams.withPublishLock;

          if (!lock) return Effect.die(new Error("Expected withPublishLock to be provided"));

          return lock(
            Effect.gen(function* () {
              if (runParams.source === "speedys") {
                yield* Deferred.succeed(passAInLock, undefined);
                yield* Deferred.await(releasePassA);
              } else {
                passBFinishedWhilePassAHeldLock = true;
              }

              return {
                source: runParams.source,
                day: runParams.day,
                runId: runParams.runId,
                status: "published",
                accepted: 1,
                observed: 1,
                yards: 1,
              } satisfies SourceRunOutcome;
            }),
          );
        };

        const passAFiber = yield* runDuePass(
          { day: today, requestedSources: ["speedys"] },
          deps.database,
          deps.callHttpWorker,
          deps.callContainer,
          deps.stopContainer,
          deps.saveHandoff,
          deps.saveDiagnostics,
          deps.saveTerminalCursor,
          deps.loadPreviousCursor,
          deps.progressStoreForSource,
          deps.checkpointStateStore,
          deps.kernelUsageStore,
          deps.autorecyclerOrgGeoStore,
          deps.weberbrothersDetailCacheStore,
          deps.yardDropGuardStore,
          deps.loadUrgiisCensusSeeds,
          deps.reportProviderStatus,
          deps.checkDrain,
          { saveCensus: publishSourceCensus, runSource: stubRunSourceOverlap },
        ).pipe(Effect.forkChild);

        yield* Deferred.await(passAInLock);

        // While Pass A holds its publish lock, Pass B runs in parallel and finishes
        // immediately without blocking on Pass A's semaphore.
        const passBResult = yield* runDuePass(
          { day: today, requestedSources: ["spartan"] },
          deps.database,
          deps.callHttpWorker,
          deps.callContainer,
          deps.stopContainer,
          deps.saveHandoff,
          deps.saveDiagnostics,
          deps.saveTerminalCursor,
          deps.loadPreviousCursor,
          deps.progressStoreForSource,
          deps.checkpointStateStore,
          deps.kernelUsageStore,
          deps.autorecyclerOrgGeoStore,
          deps.weberbrothersDetailCacheStore,
          deps.yardDropGuardStore,
          deps.loadUrgiisCensusSeeds,
          deps.reportProviderStatus,
          deps.checkDrain,
          { saveCensus: publishSourceCensus, runSource: stubRunSourceOverlap },
        );

        expect(passBResult.status).toBe("ok");
        expect(passBFinishedWhilePassAHeldLock).toBe(true);

        yield* Deferred.succeed(releasePassA, undefined);
        const passAResult = yield* Fiber.join(passAFiber);
        expect(passAResult.status).toBe("ok");

        // Part B: Two concurrent lanes WITHIN one runDuePass invocation MUST serialize
        // through that pass's local publishSemaphore.
        const firstLaneInLock = yield* Deferred.make<void>();
        const secondLaneQueued = yield* Deferred.make<void>();
        const releaseFirstLane = yield* Deferred.make<void>();
        let activeInLock = 0;
        let maxConcurrentInLock = 0;
        let secondEnteredBeforeRelease = false;
        let releasedFirst = false;

        const stubRunSourceInPass = (
          runParams: Parameters<typeof runSourceDailyIngestion>[0],
        ): ReturnType<typeof runSourceDailyIngestion> => {
          const lock = runParams.withPublishLock;

          if (!lock) return Effect.die(new Error("Expected withPublishLock to be provided"));

          return Effect.gen(function* () {
            if (runParams.source === "spartan") {
              yield* Deferred.await(firstLaneInLock);
              yield* Deferred.succeed(secondLaneQueued, undefined);
            }

            return yield* lock(
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  activeInLock += 1;

                  if (activeInLock > maxConcurrentInLock) maxConcurrentInLock = activeInLock;

                  if (runParams.source === "spartan" && !releasedFirst) {
                    secondEnteredBeforeRelease = true;
                  }
                }),
                () =>
                  Effect.gen(function* () {
                    if (runParams.source === "speedys") {
                      yield* Deferred.succeed(firstLaneInLock, undefined);
                      yield* Deferred.await(secondLaneQueued);
                      yield* Effect.sleep("25 millis");
                      releasedFirst = true;
                      yield* Deferred.await(releaseFirstLane);
                    }

                    return {
                      source: runParams.source,
                      day: runParams.day,
                      runId: runParams.runId,
                      status: "published",
                      accepted: 1,
                      observed: 1,
                      yards: 1,
                    } satisfies SourceRunOutcome;
                  }),
                () =>
                  Effect.sync(() => {
                    activeInLock -= 1;
                  }),
              ),
            );
          });
        };

        const singlePassFiber = yield* runDuePass(
          { day: today, requestedSources: ["speedys", "spartan"] },
          deps.database,
          deps.callHttpWorker,
          deps.callContainer,
          deps.stopContainer,
          deps.saveHandoff,
          deps.saveDiagnostics,
          deps.saveTerminalCursor,
          deps.loadPreviousCursor,
          deps.progressStoreForSource,
          deps.checkpointStateStore,
          deps.kernelUsageStore,
          deps.autorecyclerOrgGeoStore,
          deps.weberbrothersDetailCacheStore,
          deps.yardDropGuardStore,
          deps.loadUrgiisCensusSeeds,
          deps.reportProviderStatus,
          deps.checkDrain,
          { saveCensus: publishSourceCensus, runSource: stubRunSourceInPass },
        ).pipe(Effect.forkChild);

        yield* Deferred.await(secondLaneQueued);
        yield* Effect.sleep("40 millis");
        yield* Deferred.succeed(releaseFirstLane, undefined);

        const singlePassResult = yield* Fiber.join(singlePassFiber);
        expect(singlePassResult.status).toBe("ok");
        expect(singlePassResult.outcomes).toHaveLength(2);
        expect(maxConcurrentInLock).toBe(1);
        expect(secondEnteredBeforeRelease).toBe(false);
      }).pipe(Effect.provide(Layer.merge(dbLayer, configLayer))),
    );
  }, 30_000);
});

describe("bounded Postgres lock_timeout and hardDeadlineMs publish deferral", () => {
  test("55P03 lock timeout during inline publish saves clean deferred publish checkpoint without incrementing failed_attempts, and restores lock_timeout on commit", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();
    const statements: RecordedStatement[] = [];
    let shouldFailLock = false;

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgliteClient.PgliteClient;

        instrumentPglite(sql, {
          failLockTableWith55P03: () => shouldFailLock,
          onStatement: (stmt) => {
            statements.push(stmt);
          },
        });

        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 1,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 1 }],
        });

        const { store, checkpoints } = createMemoryCheckpointStore();
        const v1 = makeVehicle("1HGCM82633A000001", "speedys", today);
        let chunkCalls = 0;

        const runner = {
          runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> =>
            Effect.sync(() => {
              chunkCalls += 1;

              return {
                source: "speedys" as const,
                status: "complete" as const,
                terminal: true,
                cursor: { page: 1 },
                pagesProcessed: 1,
                raw: 1,
                processed: 1,
                duplicateVehicles: 0,
                rejected: 0,
                yards: [makeYard("speedys", "main")],
                vehicles: [v1],
                observedVins: [{ vin: v1.vin, locationCode: "main" }],
                errors: [],
              };
            }),
        };

        shouldFailLock = true;

        const outcome = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "lock-timeout-run-1",
          runner,
          progressStore: store,
        });

        expect(outcome).toMatchObject({
          status: "held",
          error: CHECKPOINT_RESUME_ERROR,
        });

        const lockSetCalls = statements.filter((s) => s.sql.includes("set_config('lock_timeout'"));
        expect(lockSetCalls.length).toBeGreaterThanOrEqual(1);
        expect(lockSetCalls[0]?.params[0]).toBe("90000ms");

        const saved = checkpoints.get(`${today}:speedys`);
        expect(saved?.pendingPublish?.runId).toBe("lock-timeout-run-1");
        expect(saved?.version).toBe(1);
        expect(saved?.yards).toEqual([]);
        expect(saved?.vehicles).toEqual([]);

        const [dayAfterLockTimeout] = yield* listSourceDays(today);
        expect(dayAfterLockTimeout?.failedAttempts).toBe(0);
        expect(dayAfterLockTimeout?.lastError).toBe(CHECKPOINT_RESUME_ERROR);
        expect(dayAfterLockTimeout?.published).toBe(false);

        // A 55P03 on the deferred publish resume also stays clean with failed_attempts=0.
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = ${now - 60_000}, last_completed_at = ${now - 60_000}
          WHERE source = 'speedys' AND day = ${today}::date`;

        const deferredRetryLocked = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "lock-timeout-run-2",
          runner,
          progressStore: store,
        });

        expect(deferredRetryLocked).toMatchObject({
          status: "held",
          error: CHECKPOINT_RESUME_ERROR,
        });
        expect(chunkCalls).toBe(1);

        const [dayAfterSecondLockTimeout] = yield* listSourceDays(today);
        expect(dayAfterSecondLockTimeout?.failedAttempts).toBe(0);
        expect(dayAfterSecondLockTimeout?.lastError).toBe(CHECKPOINT_RESUME_ERROR);

        // Next tick commits from the deferred checkpoint without re-crawling and
        // restores lock_timeout back to '0' immediately after acquiring LOCK TABLE.
        statements.length = 0;
        shouldFailLock = false;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = ${now - 60_000}, last_completed_at = ${now - 60_000}
          WHERE source = 'speedys' AND day = ${today}::date`;

        const committed = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "lock-timeout-run-3",
          runner,
          progressStore: store,
        });

        expect(committed).toMatchObject({
          status: "published",
          accepted: 1,
          yards: 1,
        });
        expect(chunkCalls).toBe(1);
        expect(yield* publishedRunForDay("speedys", today)).toBe("lock-timeout-run-1");

        const commitLockSetCalls = statements.filter((s) =>
          s.sql.includes("set_config('lock_timeout'"),
        );

        expect(commitLockSetCalls.map((s) => s.params[0])).toEqual(["90000ms", "0"]);
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  }, 30_000);

  test("entering publish too close to hardDeadlineMs defers cleanly without calling publishSourceCensus, and caps lock_timeout when remaining budget is below 90s", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();
    const statements: RecordedStatement[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgliteClient.PgliteClient;

        instrumentPglite(sql, {
          onStatement: (stmt) => {
            statements.push(stmt);
          },
        });

        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - DAY_MS,
          accepted: 1,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 1 }],
        });

        const { store, checkpoints } = createMemoryCheckpointStore();
        const v1 = makeVehicle("1HGCM82633A000001", "speedys", today);

        const runner = {
          runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> =>
            Effect.succeed({
              source: "speedys" as const,
              status: "complete" as const,
              terminal: true,
              cursor: { page: 1 },
              pagesProcessed: 1,
              raw: 1,
              processed: 1,
              duplicateVehicles: 0,
              rejected: 0,
              yards: [makeYard("speedys", "main")],
              vehicles: [v1],
              observedVins: [{ vin: v1.vin, locationCode: "main" }],
              errors: [],
            }),
        };

        // 1. Only 30s remain before hardDeadlineMs (below 60s publish buffer):
        //    must defer cleanly without ever executing LOCK TABLE.
        statements.length = 0;

        const outcome = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "near-deadline-run-1",
          runner,
          hardDeadlineMs: Date.now() + 30_000,
          progressStore: store,
        });

        expect(outcome).toMatchObject({
          status: "held",
          error: CHECKPOINT_RESUME_ERROR,
        });
        expect(statements.some((s) => s.sql.includes("LOCK TABLE"))).toBe(false);

        const saved = checkpoints.get(`${today}:speedys`);
        expect(saved?.pendingPublish?.runId).toBe("near-deadline-run-1");

        const [dayRow] = yield* listSourceDays(today);
        expect(dayRow?.failedAttempts).toBe(0);
        expect(dayRow?.lastError).toBe(CHECKPOINT_RESUME_ERROR);

        // 2. When 80s remain before hardDeadlineMs (60s buffer -> <=20s available),
        //    publish runs with lock_timeout capped below 20s instead of 90s.
        statements.length = 0;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = ${now - 60_000}, last_completed_at = ${now - 60_000}
          WHERE source = 'speedys' AND day = ${today}::date`;

        const committed = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: "near-deadline-run-2",
          runner,
          hardDeadlineMs: Date.now() + 80_000,
          progressStore: store,
        });

        expect(committed).toMatchObject({ status: "published", accepted: 1, yards: 1 });

        const lockSetCalls = statements.filter((s) => s.sql.includes("set_config('lock_timeout'"));
        expect(lockSetCalls).toHaveLength(2);
        const appliedTimeout = String(lockSetCalls[0]?.params[0] ?? "");
        const appliedMs = Number(appliedTimeout.replace(/ms$/u, ""));
        expect(appliedMs).toBeGreaterThan(0);
        expect(appliedMs).toBeLessThanOrEqual(20_000);
        expect(lockSetCalls[1]?.params[0]).toBe("0");
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  }, 30_000);

  test("confirmed empty yard hitting 55P03 lock timeout defers without clearing drop-guard flags, preserves confirmedDropYards on resume (including v2 reopen), and clears flags only after real commit", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();

    const yesterday = Schema.decodeUnknownSync(IngestionDay)(
      new Date(now - DAY_MS).toISOString().slice(0, 10),
    );

    // Subcase A: V1 deferred publish resume (normal resume with already-opened plan).
    {
      let shouldFailLock = false;

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgliteClient.PgliteClient;

          instrumentPglite(sql, {
            failLockTableWith55P03: () => shouldFailLock,
          });

          yield* setupDb;
          yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
          yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
          yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

          // Seed baseline with two yards: "main" (2 cars) and "empty" (2 cars).
          yield* seedSourceCensusBaseline({
            source: "speedys",
            runId: "baseline-drop",
            publishedAt: now - 2 * DAY_MS,
            accepted: 4,
            sha256: "b".repeat(64),
            yards: [
              { code: "main", accepted: 2 },
              { code: "empty", accepted: 2 },
            ],
          });

          const { store, checkpoints } = createMemoryCheckpointStore();

          // Pre-seed drop-guard flag from yesterday so today confirms "empty" dropping 2 -> 0.
          const dropFlags = new Map<string, YardDropFlagEntry>([
            [
              "empty",
              {
                flaggedDays: [yesterday],
                priorAccepted: 2,
                observedCount: 0,
                flaggedAt: now - DAY_MS,
              },
            ],
          ]);

          let saveCalls = 0;

          const yardDropGuardStore: YardDropGuardStore = {
            load: () => Effect.sync(() => Object.fromEntries(dropFlags)),
            save: (_source, flags) =>
              Effect.sync(() => {
                saveCalls += 1;
                dropFlags.clear();

                for (const [code, entry] of Object.entries(flags)) dropFlags.set(code, entry);
              }),
          };

          const v1 = makeVehicle("1HGCM82633A000011", "speedys", today);
          const v2 = makeVehicle("1HGCM82633A000012", "speedys", today);
          let chunkCalls = 0;

          const runner = {
            runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> =>
              Effect.sync(() => {
                chunkCalls += 1;

                return {
                  source: "speedys" as const,
                  status: "complete" as const,
                  terminal: true,
                  cursor: { page: 1 },
                  pagesProcessed: 1,
                  raw: 2,
                  processed: 2,
                  duplicateVehicles: 0,
                  rejected: 0,
                  yards: [makeYard("speedys", "main"), makeYard("speedys", "empty")],
                  vehicles: [v1, v2],
                  observedVins: [
                    { vin: v1.vin, locationCode: "main" },
                    { vin: v2.vin, locationCode: "main" },
                  ],
                  errors: [],
                };
              }),
          };

          // Tick 1: "empty" is confirmed dropped (prior=2 -> 0 on 2nd day), opens plan
          // with confirmedDropYards: ["empty"], then hits 55P03 on LOCK TABLE -> defers cleanly.
          shouldFailLock = true;

          const tick1 = yield* runSourceDailyIngestion({
            source: "speedys",
            day: today,
            runId: "drop-lock-run-1",
            runner,
            progressStore: store,
            yardDropGuardStore,
          });

          expect(tick1).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
          expect(checkpoints.get(`${today}:speedys`)?.pendingPublish?.runId).toBe(
            "drop-lock-run-1",
          );
          // Drop-guard flag MUST NOT be cleared on deferral!
          expect(dropFlags.has("empty")).toBe(true);
          expect(saveCalls).toBe(0);

          // Tick 2: Lock is now free -> resumes deferred publish without re-crawling,
          // passes empty-yard check via confirmedDropYards in opened plan, commits,
          // and clears drop-guard flag ONLY after real commit.
          shouldFailLock = false;
          yield* sql`UPDATE inventory.ingestion_source_day
            SET last_started_at = ${now - 60_000}, last_completed_at = ${now - 60_000}
            WHERE source = 'speedys' AND day = ${today}::date`;

          const tick2 = yield* runSourceDailyIngestion({
            source: "speedys",
            day: today,
            runId: "drop-lock-run-2",
            runner,
            progressStore: store,
            yardDropGuardStore,
          });

          expect(tick2).toMatchObject({ status: "published", accepted: 2, yards: 2 });
          expect(chunkCalls).toBe(1);
          expect(yield* publishedRunForDay("speedys", today)).toBe("drop-lock-run-1");
          expect(dropFlags.has("empty")).toBe(false);
          expect(saveCalls).toBe(1);
        }).pipe(Effect.provide(PgliteClient.layer())),
      );
    }

    // Subcase B: V2 streamed deferred publish hitting 55P03, then reopening on tick 2
    // when priorAccepted changes -> reopened plan MUST preserve confirmedDropYards!
    {
      let shouldFailLock = false;

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgliteClient.PgliteClient;

          instrumentPglite(sql, {
            failLockTableWith55P03: () => shouldFailLock,
          });

          yield* setupDb;
          yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
          yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
          yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

          yield* seedSourceCensusBaseline({
            source: "speedys",
            runId: "baseline-drop-v2",
            publishedAt: now - 2 * DAY_MS,
            accepted: 4,
            sha256: "b".repeat(64),
            yards: [
              { code: "main", accepted: 2 },
              { code: "empty", accepted: 2 },
            ],
          });

          const { store, checkpoints } = createMemoryCheckpointStore({ streamed: true });

          const dropFlags = new Map<string, YardDropFlagEntry>([
            [
              "empty",
              {
                flaggedDays: [yesterday],
                priorAccepted: 2,
                observedCount: 0,
                flaggedAt: now - DAY_MS,
              },
            ],
          ]);

          let saveCalls = 0;

          const yardDropGuardStore: YardDropGuardStore = {
            load: () => Effect.sync(() => Object.fromEntries(dropFlags)),
            save: (_source, flags) =>
              Effect.sync(() => {
                saveCalls += 1;
                dropFlags.clear();

                for (const [code, entry] of Object.entries(flags)) dropFlags.set(code, entry);
              }),
          };

          const v1 = makeVehicle("1HGCM82633A000021", "speedys", today);
          const v2 = makeVehicle("1HGCM82633A000022", "speedys", today);
          let chunkCalls = 0;

          const runner = {
            runChunk: (_req: ChunkRequest): Effect.Effect<ChunkResponse> =>
              Effect.sync(() => {
                chunkCalls += 1;

                return {
                  source: "speedys" as const,
                  status: "complete" as const,
                  terminal: true,
                  cursor: { page: 1 },
                  pagesProcessed: 1,
                  raw: 2,
                  processed: 2,
                  duplicateVehicles: 0,
                  rejected: 0,
                  yards: [makeYard("speedys", "main"), makeYard("speedys", "empty")],
                  vehicles: [v1, v2],
                  observedVins: [
                    { vin: v1.vin, locationCode: "main" },
                    { vin: v2.vin, locationCode: "main" },
                  ],
                  errors: [],
                };
              }),
          };

          shouldFailLock = true;

          const tick1 = yield* runSourceDailyIngestion({
            source: "speedys",
            day: today,
            runId: "drop-v2-lock-1",
            runner,
            progressStore: store,
            yardDropGuardStore,
          });

          expect(tick1).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
          expect(checkpoints.get(`${today}:speedys`)?.version).toBe(2);
          expect(dropFlags.has("empty")).toBe(true);
          expect(saveCalls).toBe(0);

          // Mutate priorAccepted in the opened plan so tick 2 triggers the reopen path!
          yield* sql`UPDATE inventory.source_census
            SET plan = jsonb_set(plan, '{priorAccepted}', '999'::jsonb)
            WHERE source = 'speedys' AND day = ${today}::date AND run_id = 'drop-v2-lock-1'`;

          shouldFailLock = false;
          yield* sql`UPDATE inventory.ingestion_source_day
            SET last_started_at = ${now - 60_000}, last_completed_at = ${now - 60_000}
            WHERE source = 'speedys' AND day = ${today}::date`;

          const tick2 = yield* runSourceDailyIngestion({
            source: "speedys",
            day: today,
            runId: "drop-v2-reopen-2",
            runner,
            progressStore: store,
            yardDropGuardStore,
          });

          expect(tick2).toMatchObject({ status: "published", accepted: 2, yards: 2 });
          expect(chunkCalls).toBe(1);
          expect(yield* publishedRunForDay("speedys", today)).toBe("drop-v2-reopen-2");
          expect(dropFlags.has("empty")).toBe(false);
          expect(saveCalls).toBe(1);
        }).pipe(Effect.provide(PgliteClient.layer())),
      );
    }
  }, 30_000);
});
