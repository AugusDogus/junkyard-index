import { PgliteClient } from "@effect/sql-pglite";
import { publishSourceCensus, type SaveSourceCensus } from "../publication/source.ts";
import * as Cloudflare from "alchemy/Cloudflare";
import { reifyBoundConfigProvider } from "alchemy/Runtime";
import { packEnvValue, sanitizeKey, unpackEnvValue } from "alchemy/RuntimeContext";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { describe, expect, test } from "bun:test";
import {
  Config,
  ConfigProvider,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Redacted,
  Result,
  Schema,
  Stream,
} from "effect";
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
import { openSourceCensus, refreshOpenSourceCensusPriorAccepted } from "../publication/stage.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import {
  activeAutonomousSources,
  createCoordinator,
  MAX_AUTONOMOUS_DRAIN_TTL_MS,
  MAX_PUBLISH_ATTEMPTS,
  parseAutonomousSources,
  PUBLISH_PAUSED_RETRY_DELAY_MS,
  PUBLISH_RETRY_BASE_DELAY_MS,
  PUBLISH_RETRY_MAX_DELAY_MS,
  WATCHDOG_HEARTBEAT_TIMEOUT_MS,
  type AutonomousRunnerKey,
  type AutonomousRunnerState,
  type CoordinatorEffect,
  type PublishPermit,
} from "./autonomous-coordinator.ts";
import {
  buildPerRunnerDoEntries,
  createAutonomousDoRuntime,
  decodeAutonomousCallback,
  DEFAULT_LAUNCH_RETRY_DELAYS_MS,
  DO_META_KEY,
  DO_RUNNER_PREFIX,
  handleAutonomousStorageProxy,
  LAUNCH_RETRY_WINDOW_MS,
  loadAutonomousStartContext,
  MAX_EFFECT_CONCURRENCY,
  publishAutonomousManifest,
  queryAutonomousCommittedRunIds,
  triggerDueAutonomousRunners,
  type AutonomousDoStorage,
  type PersistedDoValue,
  type StreamingAutonomousBucket,
} from "./autonomous-do.ts";
import {
  buildIngestionStatusPayload,
  createAutonomousCoordinatorDo,
  handleDrainRequest,
  runDuePass,
  workerEnvConfigLayer,
} from "../ingestion-worker.ts";
import { AUTONOMOUS_CONTAINER_INACTIVITY_TIMEOUT_MS } from "./container-do.ts";
import { recordAttemptStart } from "./day-store.ts";
import {
  mergeKernelUsageEntries,
  readKernelUsageEntries,
  type HandoffBucket,
} from "./handoff-store.ts";
import { runSourceDailyIngestion } from "./census-driver.ts";
import type { BetterStackFetch, ProviderReportState } from "./better-stack-providers.ts";
import { IngestionDay, type ChunkResponse, type IngestionSourceDay } from "./contracts.ts";
import type { RunDiagnostics } from "./run-diagnostics.ts";
import { packCensusState } from "./urgiis-terminal-bridge.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

useIngestionTestClock();

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
const T0 = Date.parse("2026-12-27T05:00:00Z");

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

function makeYard(source: CensusYard["source"], code: string): CensusYard {
  return {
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
  };
}

function makeVehicle(
  source: CensusVehicle["source"],
  locationCode: string,
  vinPrefix: string,
  index: number,
): CensusVehicle {
  return {
    source,
    vin: `${vinPrefix}${String(index).padStart(17 - vinPrefix.length, "0")}`,
    year: 2018,
    make: "Honda",
    model: "Civic",
    color: "Silver",
    stockNumber: `STK-${locationCode}-${index}`,
    imageUrl: null,
    availableDate: "2026-12-27",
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
  };
}

function createMemoryDoStorage(onWrite?: () => void) {
  const store = new Map<string, PersistedDoValue>();
  const alarms: number[] = [];
  let currentAlarm: number | null = null;

  const storage: AutonomousDoStorage = {
    getMeta: () =>
      Effect.sync(() => {
        const v = store.get(DO_META_KEY);

        return v && !("tag" in v) ? structuredClone(v) : undefined;
      }),
    listRunners: () =>
      Effect.sync(() => {
        const out = new Map<string, AutonomousRunnerState>();

        for (const [k, v] of store) {
          if (k.startsWith(DO_RUNNER_PREFIX) && "tag" in v) out.set(k, structuredClone(v));
        }

        return out;
      }),
    putBatch: (entries) =>
      Effect.sync(() => {
        onWrite?.();

        for (const [k, v] of Object.entries(entries)) store.set(k, structuredClone(v));
      }),
    getAlarm: () => Effect.sync(() => currentAlarm),
    setAlarm: (t) =>
      Effect.sync(() => {
        currentAlarm = t;
        alarms.push(t);
      }),
  };

  return {
    store,
    alarms,
    getAlarmAt: () => currentAlarm,
    clearAlarm: () => {
      currentAlarm = null;
    },
    storage,
  };
}

function createMemoryBucket() {
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly contentType: string }>();

  const putText = (key: string, text: string, contentType = "application/json") => {
    objects.set(key, { bytes: new TextEncoder().encode(text), contentType });
  };

  const bucket: StreamingAutonomousBucket = {
    put: (key, stream, opts) =>
      Stream.runCollect(stream).pipe(
        Effect.map((chunks) => {
          const arr = [...chunks];
          const total = arr.reduce((n, c) => n + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;

          for (const c of arr) {
            merged.set(c, off);
            off += c.byteLength;
          }

          objects.set(key, {
            bytes: merged,
            contentType: opts.httpMetadata?.contentType ?? "application/octet-stream",
          });

          return null;
        }),
      ),
    get: (key) =>
      Effect.sync(() => {
        const entry = objects.get(key);

        if (!entry) return null;

        return {
          body: Stream.make(entry.bytes),
          text: () => Effect.sync(() => new TextDecoder().decode(entry.bytes)),
          httpMetadata: { contentType: entry.contentType },
        };
      }),
    delete: (keys) =>
      Effect.sync(() => {
        for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
      }),
  };

  return { objects, putText, bucket };
}

describe("AutonomousCoordinatorDO runtime persistence, restart idempotency, and R2 proxy", () => {
  test("persists meta + runner:<key> BEFORE dispatching effects, survives restart between persist and effect, and avoids StartPublish deadlock", async () => {
    const events: string[] = [];
    let nowMs = T0;
    let dropNextDispatch = false;
    const dispatched: CoordinatorEffect[] = [];
    const reports: Array<readonly [IngestionSource, ProviderReportState]> = [];

    const { store, storage, getAlarmAt, clearAlarm } = createMemoryDoStorage(() =>
      events.push("persist"),
    );

    const makeRuntime = () => {
      let rt: ReturnType<typeof createAutonomousDoRuntime> | null = null;

      rt = createAutonomousDoRuntime({
        storage,
        now: () => Effect.sync(() => nowMs),
        utcDay: () => DAY,
        enabledRunners: () => ["aero"],
        queryCommittedRunIds: () => Effect.succeed(new Set<string>()),
        dispatchEffect: (eff) =>
          Effect.gen(function* () {
            events.push(`effect:${eff.tag}`);

            if (dropNextDispatch) {
              dropNextDispatch = false;

              return;
            }

            dispatched.push(eff);

            if (eff.tag === "StartPublish" && rt) {
              yield* rt.publishResult(eff.permit, { kind: "published", accepted: 120 });
            }
          }),
        reportProvider: (s, st) =>
          Effect.sync(() => {
            reports.push([s, st]);
          }),
      });

      return rt;
    };

    // Simulate DO crash right after persist and before StartContainer runs: pendingEffects still holds StartContainer.
    dropNextDispatch = true;
    const rt1 = makeRuntime();
    await Effect.runPromise(rt1.trigger(["aero"], DAY));
    expect(events[0]).toBe("persist");
    expect(events[1]).toBe("effect:StartContainer");
    expect(store.has(DO_META_KEY)).toBe(true);
    expect(store.has(`${DO_RUNNER_PREFIX}aero`)).toBe(true);

    // Re-inject the un-cleared pendingEffect as if the DO died before clearing it after dispatch.
    const snap = await Effect.runPromise(rt1.status());
    const aeroRunning = snap.runners.find(([k]) => k === "aero")?.[1];

    if (aeroRunning?.tag !== "RUNNING") throw new Error("expected aero RUNNING");

    const meta = store.get(DO_META_KEY);

    if (!meta || "tag" in meta) throw new Error("expected PersistedDoMeta");

    store.set(DO_META_KEY, {
      ...meta,
      pendingEffects: [{ tag: "StartContainer", lease: aeroRunning.lease, cp: null }],
    });

    // Fresh DO instance hydrates from per-runner storage and replays the pending StartContainer on alarm.
    const rt2 = makeRuntime();
    await Effect.runPromise(rt2.status());
    expect(getAlarmAt()).toBe(nowMs);
    clearAlarm();
    await Effect.runPromise(rt2.alarm());
    expect(dispatched.some((e) => e.tag === "StartContainer")).toBe(true);

    // Heartbeat persists even with 0 effects, then complete defers publish to alarm() without deadlock.
    nowMs += 30_000;

    const beat = await Effect.runPromise(
      rt2.callback(aeroRunning.lease, { kind: "heartbeat", prog: 1, cp: "cp-1" }),
    );

    expect(beat.status).toBe(200);

    const rt3 = makeRuntime();
    const afterRestart = await Effect.runPromise(rt3.status());
    const rehydrated = afterRestart.runners.find(([k]) => k === "aero")?.[1];
    expect(rehydrated?.tag).toBe("RUNNING");

    if (rehydrated?.tag === "RUNNING") {
      expect(rehydrated.everBeat).toBe(true);
      expect(rehydrated.meta.cp).toBe("cp-1");
    }

    nowMs += 30_000;

    const done = await Effect.runPromise(
      rt3.callback(aeroRunning.lease, {
        kind: "complete",
        manifest: `progress/v2/${DAY}/aero/complete-test.json`,
      }),
    );

    expect(done.status).toBe(200);
    expect(getAlarmAt()).toBe(nowMs);
    clearAlarm();
    await Effect.runPromise(rt3.alarm());

    const finalSnap = await Effect.runPromise(rt3.status());
    expect(finalSnap.runners.find(([k]) => k === "aero")?.[1].tag).toBe("PUBLISHED");
    expect(reports).toEqual([["aero", "published"]]);
  });

  test("Item 1: alarm never starves over a simulated hour while 3 runners heartbeat every 60s and 1 runner dies at t=0", async () => {
    let nowMs = T0;
    const { storage, getAlarmAt, clearAlarm } = createMemoryDoStorage();
    const startsByKey = new Map<AutonomousRunnerKey, number>();

    const rt = createAutonomousDoRuntime({
      storage,
      now: () => Effect.sync(() => nowMs),
      utcDay: () => DAY,
      enabledRunners: () => ["aero", "byot", "joliet", "brandywine"],
      queryCommittedRunIds: () => Effect.succeed(new Set<string>()),
      dispatchEffect: (eff) =>
        Effect.sync(() => {
          if (eff.tag === "StartContainer") {
            startsByKey.set(eff.lease.runnerKey, (startsByKey.get(eff.lease.runnerKey) ?? 0) + 1);
          }
        }),
      reportProvider: () => Effect.void,
    });

    await Effect.runPromise(rt.trigger(["aero", "byot", "joliet", "brandywine"], DAY));
    const snap0 = await Effect.runPromise(rt.status());
    const liveLeases = new Map<AutonomousRunnerKey, { runId: string; leaseToken: string }>();

    for (const [k, r] of snap0.runners) {
      if (r.tag === "RUNNING") liveLeases.set(k, r.lease);
    }

    // Stagger heartbeats every 20s for 1 simulated hour (3 runners * 60s cadence); brandywine never beats.
    const alive: readonly AutonomousRunnerKey[] = ["aero", "byot", "joliet"];
    let alarmFires = 0;

    for (let sec = 20; sec <= 3_600; sec += 20) {
      nowMs = T0 + sec * 1_000;

      const alarmDue = getAlarmAt();

      if (alarmDue !== null && nowMs >= alarmDue) {
        clearAlarm();
        alarmFires += 1;
        await Effect.runPromise(rt.alarm());
      }

      const rk = alive[(sec / 20 - 1) % alive.length];
      const lease = rk ? liveLeases.get(rk) : undefined;

      if (rk && lease) {
        const res = await Effect.runPromise(
          rt.callback({ runnerKey: rk, ...lease }, { kind: "heartbeat", prog: sec, cp: null }),
        );

        expect(res.status).toBe(200);
      }
    }

    expect(alarmFires).toBeGreaterThanOrEqual(55);
    expect(startsByKey.get("brandywine")).toBeGreaterThan(1);

    const endSnap = await Effect.runPromise(rt.status());
    expect(endSnap.runners.find(([k]) => k === "brandywine")?.[1].tag).toBe("HELD_FAILED");
    expect(endSnap.runners.find(([k]) => k === "aero")?.[1].tag).toBe("RUNNING");
  });

  test("Item 2: complete returns immediately without inline publish/destroy, DestroyContainer errors cannot abort publish, and alarm runs strictly 1 publish per invocation", async () => {
    let nowMs = T0;
    const { storage, getAlarmAt, clearAlarm } = createMemoryDoStorage();
    const publishedOrder: AutonomousRunnerKey[] = [];
    let inlineDispatches = 0;
    let inCallback = false;
    let publishesThisAlarm = 0;
    let maxPublishesInOneAlarm = 0;
    let activePublishDepth = 0;
    let maxPublishDepth = 0;
    let destroyAttempts = 0;
    let rt: ReturnType<typeof createAutonomousDoRuntime> | null = null;

    rt = createAutonomousDoRuntime({
      storage,
      now: () => Effect.sync(() => nowMs),
      utcDay: () => DAY,
      enabledRunners: () => ["aero", "byot", "joliet"],
      queryCommittedRunIds: () => Effect.succeed(new Set<string>()),
      dispatchEffect: (eff) =>
        Effect.gen(function* () {
          if (inCallback) inlineDispatches += 1;

          if (eff.tag === "DestroyContainer") {
            destroyAttempts += 1;

            // Simulate DestroyContainer failure; publishing must still proceed unimpeded.
            return yield* Effect.fail(new Error("container already gone"));
          }

          if (eff.tag === "StartPublish" && rt) {
            publishesThisAlarm += 1;
            maxPublishesInOneAlarm = Math.max(maxPublishesInOneAlarm, publishesThisAlarm);
            activePublishDepth += 1;
            maxPublishDepth = Math.max(maxPublishDepth, activePublishDepth);
            publishedOrder.push(eff.permit.runnerKey);
            yield* rt.publishResult(eff.permit, { kind: "published", accepted: 100 });
            activePublishDepth -= 1;
          }
        }),
      reportProvider: () => Effect.void,
    });

    await Effect.runPromise(rt.trigger(["aero", "byot", "joliet"], DAY));
    const snap = await Effect.runPromise(rt.status());

    const leases = snap.runners.flatMap(([k, r]) =>
      r.tag === "RUNNING" ? ([[k, r.lease]] as const) : [],
    );

    expect(leases).toHaveLength(3);

    // All 3 complete back-to-back: each returns 200 immediately with zero inline DestroyContainer/StartPublish.
    nowMs += 5_000;

    for (const [k, lease] of leases) {
      inCallback = true;

      const res = await Effect.runPromise(
        rt.callback(lease, { kind: "complete", manifest: `progress/v2/${DAY}/${k}/complete.json` }),
      );

      inCallback = false;
      expect(res.status).toBe(200);
    }

    expect(inlineDispatches).toBe(0);
    expect(publishedOrder).toEqual([]);
    expect(getAlarmAt()).toBe(nowMs);

    // Alarm #1: drains DestroyContainer (even though it fails) and runs strictly 1 publish (aero), scheduling immediate alarm for next.
    clearAlarm();
    publishesThisAlarm = 0;
    await Effect.runPromise(rt.alarm());
    expect(destroyAttempts).toBe(3);
    expect(publishedOrder).toEqual(["aero"]);
    expect(getAlarmAt()).toBe(nowMs);

    // Alarm #2: runs strictly 1 publish (byot), scheduling immediate alarm for joliet.
    clearAlarm();
    publishesThisAlarm = 0;
    await Effect.runPromise(rt.alarm());
    expect(publishedOrder).toEqual(["aero", "byot"]);
    expect(getAlarmAt()).toBe(nowMs);

    // Alarm #3: runs strictly 1 publish (joliet); queue is empty and all runners are terminal so no further alarm is set.
    clearAlarm();
    publishesThisAlarm = 0;
    await Effect.runPromise(rt.alarm());
    expect(publishedOrder).toEqual(["aero", "byot", "joliet"]);
    expect(getAlarmAt()).toBeNull();
    expect(maxPublishesInOneAlarm).toBe(1);
    expect(maxPublishDepth).toBe(1);
  });

  test("Item 3: starts 25 containers in bounded parallel batches (concurrency <= 10) without interleaving publishes", async () => {
    const { storage } = createMemoryDoStorage();

    const keys = parseAutonomousSources("*")
      .filter((k) => !k.startsWith("urgiis:") && k !== "joliet" && k !== "littleton")
      .slice(0, 25);

    expect(keys).toHaveLength(25);

    let inFlight = 0;
    let maxInFlight = 0;
    let startedCount = 0;
    let interleavedPublishes = 0;
    let cumulativeDurationMs = 0;

    const rt = createAutonomousDoRuntime({
      storage,
      now: () => Effect.succeed(T0),
      utcDay: () => DAY,
      enabledRunners: () => keys,
      queryCommittedRunIds: () => Effect.succeed(new Set<string>()),
      dispatchEffect: (eff) =>
        Effect.promise(async () => {
          if (eff.tag === "StartPublish") {
            interleavedPublishes += 1;

            return;
          }

          if (eff.tag !== "StartContainer") return;

          const itemStart = Date.now();
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 20));
          cumulativeDurationMs += Date.now() - itemStart;
          startedCount += 1;
          inFlight -= 1;
        }),
      reportProvider: () => Effect.void,
    });

    const tStart = Date.now();
    await Effect.runPromise(rt.trigger(keys, DAY));
    const elapsedMs = Date.now() - tStart;

    expect(startedCount).toBe(25);
    expect(interleavedPublishes).toBe(0);
    expect(maxInFlight).toBe(MAX_EFFECT_CONCURRENCY);
    // Batched concurrency of 10 overlaps sleeps so total wall time is far below cumulative work time.
    expect(elapsedMs).toBeLessThan(cumulativeDurationMs / 3);
  });

  test("Item 4: triggerDueAutonomousRunners fails closed when listSourceDays errors", async () => {
    const triggered: Array<readonly AutonomousRunnerKey[]> = [];

    const failedTick = await Effect.runPromise(
      triggerDueAutonomousRunners(
        ["aero", "byot"],
        DAY,
        () => Effect.fail(new Error("planetscale unavailable")),
        (keys) =>
          Effect.sync(() => {
            triggered.push(keys);
          }),
      ),
    );

    expect(failedTick).toEqual({ skipped: true, due: 0 });
    expect(triggered).toHaveLength(0);

    const legacyAero: IngestionSourceDay = {
      source: "aero",
      day: DAY,
      attempts: 1,
      failedAttempts: 0,
      published: false,
      validationRejected: false,
      lastStartedAt: T0,
      lastCompletedAt: null,
      lastRunId: `cf-aero-${DAY}-1`,
      lastError: null,
    };

    const okTick = await Effect.runPromise(
      triggerDueAutonomousRunners(
        ["aero", "byot"],
        DAY,
        () => Effect.succeed([legacyAero]),
        (keys) =>
          Effect.sync(() => {
            triggered.push(keys);
          }),
      ),
    );

    expect(okTick).toEqual({ skipped: false, due: 1 });
    expect(triggered).toEqual([["byot"]]);
  });

  test("enforces R2 proxy 401/403/409/411/413/404/204/200 and Schema callback decoding", async () => {
    const { storage } = createMemoryDoStorage();
    const { bucket } = createMemoryBucket();

    const rt = createAutonomousDoRuntime({
      storage,
      bucket,
      now: () => Effect.succeed(T0),
      utcDay: () => DAY,
      enabledRunners: () => ["aero"],
      queryCommittedRunIds: () => Effect.succeed(new Set()),
      dispatchEffect: () => Effect.void,
      reportProvider: () => Effect.void,
    });

    await Effect.runPromise(rt.trigger(["aero"], DAY));
    const snap = await Effect.runPromise(rt.status());
    const running = snap.runners.find(([k]) => k === "aero")?.[1];

    if (running?.tag !== "RUNNING") throw new Error("expected aero RUNNING");

    const key = `progress/v2/${DAY}/aero/parts/p0.json`;
    const badSec = await Effect.runPromise(rt.authorizeR2(false, running.lease, "PUT", key));
    expect(badSec.ok ? 200 : badSec.status).toBe(401);

    const badTok = await Effect.runPromise(
      rt.authorizeR2(true, { ...running.lease, leaseToken: "stale" }, "PUT", key),
    );

    expect(badTok.ok ? 200 : badTok.status).toBe(409);

    const badPath = await Effect.runPromise(
      rt.authorizeR2(true, running.lease, "PUT", `progress/v2/${DAY}/byot/parts/p0.json`),
    );

    expect(badPath.ok ? 200 : badPath.status).toBe(403);

    const putAuth = await Effect.runPromise(rt.authorizeR2(true, running.lease, "PUT", key));

    if (!putAuth.ok) throw new Error("expected valid PUT grant");

    const missingLen = await Effect.runPromise(
      handleAutonomousStorageProxy({
        grant: putAuth.grant,
        contentLengthHeader: undefined,
        contentTypeHeader: "application/json",
        stream: Stream.make(new TextEncoder().encode("{}")),
        bucket,
      }),
    );

    expect(missingLen.status).toBe(411);

    const tooBig = await Effect.runPromise(
      handleAutonomousStorageProxy({
        grant: putAuth.grant,
        contentLengthHeader: String(40 * 1024 * 1024),
        contentTypeHeader: "application/json",
        stream: Stream.make(new TextEncoder().encode("{}")),
        bucket,
      }),
    );

    expect(tooBig.status).toBe(413);

    const payload = new TextEncoder().encode('{"hello":"world"}');

    const putOk = await Effect.runPromise(
      handleAutonomousStorageProxy({
        grant: putAuth.grant,
        contentLengthHeader: String(payload.byteLength),
        contentTypeHeader: "application/json",
        stream: Stream.make(payload),
        bucket,
      }),
    );

    expect(putOk.status).toBe(204);

    const getAuth = await Effect.runPromise(rt.authorizeR2(true, running.lease, "GET", key));

    if (!getAuth.ok) throw new Error("expected valid GET grant");

    const getOk = await Effect.runPromise(
      handleAutonomousStorageProxy({
        grant: getAuth.grant,
        contentLengthHeader: undefined,
        contentTypeHeader: undefined,
        stream: Stream.empty,
        bucket,
      }),
    );

    expect(getOk.status).toBe(200);

    const delAuth = await Effect.runPromise(rt.authorizeR2(true, running.lease, "DELETE", key));

    if (!delAuth.ok) throw new Error("expected valid DELETE grant");

    const delOk = await Effect.runPromise(
      handleAutonomousStorageProxy({
        grant: delAuth.grant,
        contentLengthHeader: undefined,
        contentTypeHeader: undefined,
        stream: Stream.empty,
        bucket,
      }),
    );

    expect(delOk.status).toBe(204);

    const getMissing = await Effect.runPromise(
      handleAutonomousStorageProxy({
        grant: getAuth.grant,
        contentLengthHeader: undefined,
        contentTypeHeader: undefined,
        stream: Stream.empty,
        bucket,
      }),
    );

    expect(getMissing.status).toBe(404);

    expect(
      decodeAutonomousCallback("complete", '{"runnerKey":"aero","runId":"r1","leaseToken":"t"}'),
    ).toBeNull();
    expect(
      decodeAutonomousCallback(
        "failed",
        '{"runnerKey":"aero","runId":"r1","leaseToken":"t","error":"boom"}',
      )?.cb,
    ).toEqual({ kind: "failed", error: "boom", cp: null });
  });

  test("Req 5: measures exact serialized DO storage byte size for all active runners (128 KiB per-key limit)", () => {
    const allRunners = parseAutonomousSources("*");
    expect(allRunners.length).toBeGreaterThanOrEqual(110);

    const coord = createCoordinator(DAY);

    for (const [idx, key] of allRunners.entries()) {
      coord.trigger(key, T0 + idx);
      const r = coord.runners.get(key);

      if (r?.tag === "RUNNING") {
        coord.handleCallback(
          r.lease,
          {
            kind: "heartbeat",
            prog: 12,
            cp: `progress/v2/${DAY}/${key}/checkpoint.json#12`,
          },
          T0 + idx + 1_000,
        );
      }
    }

    const snap = coord.snapshot();
    const entries = buildPerRunnerDoEntries(snap, []);
    const enc = new TextEncoder();
    const monolithicBytes = enc.encode(JSON.stringify(snap)).byteLength;
    const metaBytes = enc.encode(JSON.stringify(entries[DO_META_KEY])).byteLength;
    let maxRunnerBytes = 0;

    for (const [k, v] of Object.entries(entries)) {
      if (!k.startsWith(DO_RUNNER_PREFIX)) continue;

      maxRunnerBytes = Math.max(maxRunnerBytes, enc.encode(JSON.stringify(v)).byteLength);
    }

    expect(metaBytes).toBeLessThan(16_384);
    expect(maxRunnerBytes).toBeLessThan(4_096);
    expect(monolithicBytes).toBeGreaterThan(metaBytes);
  });
});

describe("PGlite integration: publishAutonomousManifest legacy reuse and duplicate-publish timeout safety", () => {
  test("Req 1 + Orig 2: publishes via exact legacy pipeline, enforces drop guard, and handles sequential + concurrent duplicate publishes safely", async () => {
    const clientLayer = PgliteClient.layer({});

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
        const yesterdayMs = Date.now() - 86_400_000;

        yield* seedSourceCensusBaseline({
          source: "aero",
          runId: "seed-aero-prev",
          publishedAt: yesterdayMs,
          accepted: 50,
          sha256: "a".repeat(64),
          yards: [{ code: "aero-main", accepted: 50 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const { putText, bucket } = createMemoryBucket();

        const runId = `auto-aero-${today}-1`;
        const part0 = `progress/v2/${today}/aero/parts/${runId}-p0.json`;
        const part1 = `progress/v2/${today}/aero/parts/${runId}-p1.json`;
        const manifestKey = `progress/v2/${today}/aero/complete-${runId}.json`;
        const yard = makeYard("aero", "aero-main");

        const vehiclesA = Array.from({ length: 25 }, (_, i) =>
          makeVehicle("aero", "aero-main", "1HGCM826", i + 1),
        );

        const vehiclesB = Array.from({ length: 25 }, (_, i) =>
          makeVehicle("aero", "aero-main", "2HGCM826", i + 1),
        );

        const chunk0: ChunkResponse = {
          source: "aero",
          status: "paused",
          terminal: false,
          cursor: null,
          pagesProcessed: 1,
          raw: vehiclesA.length,
          processed: vehiclesA.length,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles: vehiclesA,
          yards: [yard],
          observedVins: vehiclesA.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
          errors: [],
        };

        const chunk1: ChunkResponse = {
          source: "aero",
          status: "paused",
          terminal: false,
          cursor: null,
          pagesProcessed: 1,
          raw: vehiclesB.length,
          processed: vehiclesB.length,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles: vehiclesB,
          yards: [yard],
          observedVins: vehiclesB.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
          errors: [],
        };

        putText(part0, JSON.stringify(chunk0));
        putText(part1, JSON.stringify(chunk1));
        putText(
          manifestKey,
          JSON.stringify({
            version: 1,
            runnerKey: "aero",
            source: "aero",
            day: today,
            runId,
            parts: [part0, part1],
            cursor: { done: true },
          }),
        );

        // SAFETY: test permit matching the manifest created above.
        const permit = {
          runnerKey: "aero" as AutonomousRunnerKey,
          runId,
          manifest: manifestKey,
        } as PublishPermit;

        // 1. Concurrent duplicate publish (simulating PUBLISH_TIMEOUT_MS requeue while publish #1 is still in flight!).
        const [r1, r2] = yield* Effect.all(
          [
            publishAutonomousManifest({ permit, bucket }),
            publishAutonomousManifest({ permit, bucket }),
          ],
          { concurrency: 2 },
        );

        expect(r1.kind === "published" || r2.kind === "published").toBe(true);
        expect(r1.kind !== "rejected" && r2.kind !== "rejected").toBe(true);

        const vehicleRows = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM inventory.vehicle WHERE source = 'aero'
        `;

        expect(Number(vehicleRows[0]?.count)).toBe(50);

        const censusRows = yield* sql<{ run_id: string; has_receipt: boolean }>`
          SELECT run_id, receipt IS NOT NULL AS has_receipt
          FROM inventory.source_census
          WHERE source = 'aero' AND day = ${today}
        `;

        expect(censusRows).toHaveLength(1);
        expect(censusRows[0]?.run_id).toBe(runId);
        expect(censusRows[0]?.has_receipt).toBe(true);

        // 2. Sequential repeat publish after commit returns published with 0 duplicates.
        const r3 = yield* publishAutonomousManifest({ permit, bucket });
        expect(r3).toEqual({ kind: "published", accepted: 0 });

        const vehicleRowsAfter = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM inventory.vehicle WHERE source = 'aero'
        `;

        expect(Number(vehicleRowsAfter[0]?.count)).toBe(50);

        // 3. Exact legacy drop guard reuse: seed a 500-vehicle prior baseline for a second source (`byot`)
        //    and publish a manifest with only 5 vehicles -> legacy source census validation/drop guard rejects it!
        yield* seedSourceCensusBaseline({
          source: "byot",
          runId: "seed-byot-prev",
          publishedAt: yesterdayMs,
          accepted: 500,
          sha256: "b".repeat(64),
          yards: [{ code: "byot-1", accepted: 500 }],
        });

        const dropRunId = `auto-byot-${today}-1`;
        const dropPart = `progress/v2/${today}/byot/parts/${dropRunId}-p0.json`;
        const dropManifest = `progress/v2/${today}/byot/complete-${dropRunId}.json`;

        const dropVehicles = Array.from({ length: 5 }, (_, i) =>
          makeVehicle("byot", "byot-1", "3HGCM826", i + 1),
        );

        const dropChunk: ChunkResponse = {
          source: "byot",
          status: "paused",
          terminal: false,
          cursor: null,
          pagesProcessed: 1,
          raw: dropVehicles.length,
          processed: dropVehicles.length,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles: dropVehicles,
          yards: [makeYard("byot", "byot-1")],
          observedVins: dropVehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
          errors: [],
        };

        putText(dropPart, JSON.stringify(dropChunk));
        putText(
          dropManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "byot",
            source: "byot",
            day: today,
            runId: dropRunId,
            parts: [dropPart],
            cursor: null,
          }),
        );

        // SAFETY: test permit matching the drop-guard manifest created above.
        const dropPermit = {
          runnerKey: "byot" as AutonomousRunnerKey,
          runId: dropRunId,
          manifest: dropManifest,
        } as PublishPermit;

        const dropRes = yield* publishAutonomousManifest({ permit: dropPermit, bucket });
        expect(dropRes.kind).toBe("rejected");

        // 4. Same-day republish (`republish: true`, used by per-tenant `urgiis:<tenant>`):
        //    proves concurrent + sequential duplicate publish with the SAME `(source, day, runId)`
        //    is refused/repeated harmlessly at `inventory.source_census` with zero duplicate vehicles.
        yield* seedSourceCensusBaseline({
          source: "urgiis",
          runId: "seed-urgiis-prev",
          publishedAt: yesterdayMs,
          accepted: 1_000,
          sha256: "c".repeat(64),
          yards: [
            { code: "eagle-martinsburg", accepted: 500 },
            { code: "linders", accepted: 500 },
          ],
        });

        const urgRunId = `auto-urgiis_eagle-${today}-1`;
        const urgPart = `progress/v2/${today}/urgiis:eagle/parts/${urgRunId}-p0.json`;
        const urgManifest = `progress/v2/${today}/urgiis:eagle/complete-${urgRunId}.json`;

        const urgVehicles = Array.from({ length: 500 }, (_, i) =>
          makeVehicle("urgiis", "eagle-martinsburg", "4HGCM826", i + 1),
        );

        const urgChunk: ChunkResponse = {
          source: "urgiis",
          status: "paused",
          terminal: false,
          cursor: null,
          pagesProcessed: 1,
          raw: urgVehicles.length,
          processed: urgVehicles.length,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles: urgVehicles,
          yards: [makeYard("urgiis", "eagle-martinsburg")],
          observedVins: urgVehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
          errors: [],
        };

        putText(urgPart, JSON.stringify(urgChunk));
        putText(
          urgManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "urgiis:eagle",
            source: "urgiis",
            day: today,
            runId: urgRunId,
            parts: [urgPart],
            cursor: null,
          }),
        );

        // SAFETY: test permit matching the urgiis:eagle manifest created above.
        const urgPermit = {
          runnerKey: "urgiis:eagle" as AutonomousRunnerKey,
          runId: urgRunId,
          manifest: urgManifest,
        } as PublishPermit;

        const [u1, u2] = yield* Effect.all(
          [
            publishAutonomousManifest({ permit: urgPermit, bucket }),
            publishAutonomousManifest({ permit: urgPermit, bucket }),
          ],
          { concurrency: 2 },
        );

        expect(u1.kind === "published" || u2.kind === "published").toBe(true);
        expect(u1.kind !== "rejected" && u2.kind !== "rejected").toBe(true);

        const u3 = yield* publishAutonomousManifest({ permit: urgPermit, bucket });
        expect(u3).toEqual({ kind: "published", accepted: 0 });

        const urgVehicleCount = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM inventory.vehicle WHERE source = 'urgiis' AND location_code = 'eagle-martinsburg'
        `;

        expect(Number(urgVehicleCount[0]?.count)).toBe(500);

        const urgCensusRows = yield* sql<{ run_id: string }>`
          SELECT run_id FROM inventory.source_census WHERE source = 'urgiis' AND day = ${today} AND run_id = ${urgRunId} AND receipt IS NOT NULL
        `;

        expect(urgCensusRows).toHaveLength(1);
      }).pipe(Effect.provide(clientLayer)),
    );
  }, 60_000);

  test("Item 1 + Item 2 + Item 5: omitted ttlMs activates drain (never clears), /status and drain wait until autonomous runner saves & stops, and republish: true re-triggers published runner", async () => {
    const store = createMemoryDoStorage();
    let nowMs = T0;
    const dispatched: CoordinatorEffect[] = [];

    const runtime = createAutonomousDoRuntime({
      storage: store.storage,
      now: () => Effect.sync(() => nowMs),
      utcDay: () => DAY,
      enabledRunners: () => ["aero"],
      queryCommittedRunIds: () => Effect.succeed(new Set()),
      dispatchEffect: (eff) =>
        Effect.sync(() => {
          dispatched.push(eff);
        }),
      reportProvider: () => Effect.void,
    });

    await Effect.runPromise(runtime.trigger(["aero"], DAY));
    const startEff = dispatched.find((e) => e.tag === "StartContainer");
    expect(startEff?.tag).toBe("StartContainer");

    if (startEff?.tag !== "StartContainer") throw new Error("expected StartContainer");

    // Item 1: POST /drain with omitted ttlMs MUST activate drain (never clear!) and emit RequestCheckpointAndStop.
    const drainDispatch = {
      setDrain: (ttlMs?: number) =>
        runtime.setDrain(ttlMs).pipe(
          Effect.map((r) => ({
            draining: true as const,
            drainUntil: r.drainUntil,
            activePasses: [],
            activeOperatorPass: null,
          })),
        ),
      clearDrain: () =>
        runtime.clearDrain().pipe(
          Effect.map((r) => ({
            draining: false as const,
            drainUntil: r.drainUntil,
            resumedPasses: [],
            activePasses: [],
            activeOperatorPass: null,
          })),
        ),
      getActiveSources: () => runtime.status().pipe(Effect.map(activeAutonomousSources)),
    };

    const postDrain = await Effect.runPromise(handleDrainRequest("POST", {}, drainDispatch));

    expect(postDrain.status).toBe(200);
    expect(postDrain.body.drainUntil).toBe(T0 + MAX_AUTONOMOUS_DRAIN_TTL_MS);
    expect(postDrain.body.activeSources).toEqual(["aero"]);
    expect(
      dispatched.some(
        (e) => e.tag === "RequestCheckpointAndStop" && e.runId === startEff.lease.runId,
      ),
    ).toBe(true);

    // Item 2: GET /status reports autonomous runner as active while RUNNING during drain.
    const runningSnap = await Effect.runPromise(runtime.status());

    const statusWhileRunning = buildIngestionStatusPayload({
      day: DAY,
      enabled: ["aero"],
      paused: new Set(),
      days: [],
      nowMs,
      lastPublishedAt: new Map(),
      resumableSources: new Set(),
      operatorPasses: null,
      autonomous: runningSnap,
    });

    expect(statusWhileRunning.autonomous?.runners[0]?.[1].tag).toBe("RUNNING");
    expect(statusWhileRunning.drain.active).toBe(true);
    expect(statusWhileRunning.drain.activeSources).toEqual(["aero"]);

    // Container finishes flushing checkpoint and reports interrupted_deploy -> no longer active!
    nowMs += 5_000;

    const ack = await Effect.runPromise(
      runtime.callback(startEff.lease, {
        kind: "interrupted_deploy",
        cp: `progress/v2/${DAY}/aero/checkpoint.json#1`,
      }),
    );

    expect(ack.ok).toBe(true);

    const stoppedSnap = await Effect.runPromise(runtime.status());

    const statusAfterStop = buildIngestionStatusPayload({
      day: DAY,
      enabled: ["aero"],
      paused: new Set(),
      days: [],
      nowMs,
      lastPublishedAt: new Map(),
      resumableSources: new Set(),
      operatorPasses: null,
      autonomous: stoppedSnap,
    });

    expect(statusAfterStop.autonomous?.runners[0]?.[1].tag).toBe("INTERRUPTED_DEPLOY");
    expect(statusAfterStop.drain.active).toBe(true);
    expect(statusAfterStop.drain.activeSources).toEqual([]);

    // DELETE /drain calls clearDrain() explicitly -> resumes aero from checkpoint.
    nowMs += 1_000;

    const clearDrain = await Effect.runPromise(handleDrainRequest("DELETE", {}, drainDispatch));

    expect(clearDrain.status).toBe(200);
    expect(clearDrain.body.drainUntil).toBeNull();
    const resumedStarts = dispatched.filter((e) => e.tag === "StartContainer");
    expect(resumedStarts).toHaveLength(2);
    const secondStart = resumedStarts[1];
    expect(secondStart?.tag).toBe("StartContainer");

    if (secondStart?.tag !== "StartContainer") throw new Error("expected resumed StartContainer");

    // Complete + publish aero, then verify republish: false skips while republish: true re-launches with permit.republish === true.
    await Effect.runPromise(
      runtime.callback(secondStart.lease, {
        kind: "complete",
        manifest: `progress/v2/${DAY}/aero/complete-${secondStart.lease.runId}.json`,
      }),
    );
    await Effect.runPromise(runtime.alarm());
    const firstPub = dispatched.find((e) => e.tag === "StartPublish");
    expect(firstPub?.tag).toBe("StartPublish");

    if (firstPub?.tag !== "StartPublish") throw new Error("expected first StartPublish");

    await Effect.runPromise(
      runtime.publishResult(firstPub.permit, { kind: "published", accepted: 50 }),
    );

    const skippedTrigger = await Effect.runPromise(runtime.trigger(["aero"], DAY, false));
    expect(skippedTrigger.started).toEqual([]);

    const republishTrigger = await Effect.runPromise(runtime.trigger(["aero"], DAY, true));
    expect(republishTrigger.started).toEqual(["aero"]);

    const thirdStart = dispatched.filter((e) => e.tag === "StartContainer")[2];
    expect(thirdStart?.tag).toBe("StartContainer");

    if (thirdStart?.tag !== "StartContainer") throw new Error("expected republish StartContainer");

    await Effect.runPromise(
      runtime.callback(thirdStart.lease, {
        kind: "complete",
        manifest: `progress/v2/${DAY}/aero/complete-${thirdStart.lease.runId}.json`,
      }),
    );
    await Effect.runPromise(runtime.alarm());
    const secondPub = dispatched.filter((e) => e.tag === "StartPublish")[1];
    expect(secondPub?.tag).toBe("StartPublish");

    if (secondPub?.tag === "StartPublish") expect(secondPub.permit.republish).toBe(true);

    // Item 5: autonomous container inactivity timeout is configured above 0.
    expect(AUTONOMOUS_CONTAINER_INACTIVITY_TIMEOUT_MS).toBeGreaterThanOrEqual(5 * 60_000);
  });

  test("Item 4: loadAutonomousStartContext supplies previousCursor, URG monolithic bridge, all sourceContext kinds, Kernel usage, and recording flag", async () => {
    const objects = new Map<string, string>();

    const bucket: HandoffBucket & StreamingAutonomousBucket = {
      put: () => Effect.void,
      get: (key) =>
        Effect.sync(() => {
          const text = objects.get(key);

          if (text === undefined) return null;

          return {
            body: Stream.make(new TextEncoder().encode(text)),
            text: () => Effect.succeed(text),
            httpMetadata: { contentType: "text/plain" },
          };
        }),
      delete: (keys) =>
        Effect.sync(() => {
          for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
        }),
      list: (opts) =>
        Effect.sync(() => ({
          objects: [...objects.keys()].flatMap((key) =>
            !opts?.prefix || key.startsWith(opts.prefix) ? [{ key }] : [],
          ),
          truncated: false,
        })),
    };

    const monoStatePath = "terminal-checkpoint-state/v1/urgiis/old-run/state.json.gz";

    const monoPacked = packCensusState({
      version: 1,
      tenants: [
        { code: "eagle", scope: "eagle-v1", acceptedAt: T0 - 86_400_000, entries: [{ id: "e1" }] },
        {
          code: "linders",
          scope: "linders-v1",
          acceptedAt: T0 - 86_400_000,
          entries: [{ id: "l1" }],
        },
      ],
    });

    objects.set(monoStatePath, monoPacked);
    objects.set(
      "terminal-cursor/v1/urgiis.json",
      JSON.stringify({
        version: 1,
        source: "urgiis",
        day: "2026-12-26",
        runId: "cf-urgiis-old",
        publishedAt: T0 - 86_400_000,
        terminalCursor: { kind: "urgiis-v1", statePath: monoStatePath },
        checkpointStatePath: monoStatePath,
      }),
    );
    objects.set("urgiis-census-seeds/v1/eagle/state.json.gz", "eagle-seed-bytes");
    objects.set("urgiis-census-seeds/v1/fitz/state.json.gz", "fitz-seed-bytes");

    const urgCtx = await Effect.runPromise(
      loadAutonomousStartContext({
        runnerKey: "urgiis:eagle",
        day: DAY,
        runId: "auto-urgiis_eagle-2026-12-27-1",
        nowMs: T0,
        bucket,
        incrementalSources: new Set<IngestionSource>(["urgiis", "byot"]),
        recordingSources: new Set<IngestionSource>(["urgiis"]),
        loadSourceContext: () => Effect.succeed(undefined),
      }),
    );

    expect(urgCtx.previousCheckpointStatePath).toContain(
      "terminal-checkpoint-state/v1/urgiis:eagle/",
    );
    expect(urgCtx.previousCursor).toMatchObject({
      source: "urgiis",
      statePath: urgCtx.previousCheckpointStatePath,
    });
    expect(urgCtx.previousCheckpointState).toBeDefined();
    // Single-tenant URG launch MUST load ONLY eagle's seed, never sibling fitz's seed!
    expect(urgCtx.sourceContext).toEqual({
      data: {
        kind: "urgiis",
        censusSeeds: {
          "urgiis-census-seeds/v1/eagle/state.json.gz": `snapshot-gzip-v1:${Buffer.from("eagle-seed-bytes").toString("base64")}`,
        },
      },
      kernelUsage: [],
    });
    expect(urgCtx.recordingEnabled).toBe(true);

    // UPullRParts: Postgres sourceContext + metered Kernel usage ledger (ready and corrupt fail-closed).
    objects.set(
      "kernel-usage/v1/upullrparts/2026-12.json",
      JSON.stringify({
        version: 1,
        source: "upullrparts",
        month: "2026-12",
        entries: [
          {
            id: "k1",
            source: "upullrparts",
            mode: "headless",
            startedAt: T0 - 10_000,
            endedAt: T0 - 5_000,
          },
        ],
      }),
    );

    const upullCtx = await Effect.runPromise(
      loadAutonomousStartContext({
        runnerKey: "upullrparts",
        day: DAY,
        runId: "auto-upullrparts-1",
        nowMs: T0,
        bucket,
        incrementalSources: new Set<IngestionSource>(["urgiis"]),
        recordingSources: new Set(),
        loadSourceContext: () => Effect.succeed("gzip:upullrparts-rows"),
      }),
    );

    expect(upullCtx.previousCursor).toBeNull();
    expect(upullCtx.sourceContext).toEqual({
      data: "gzip:upullrparts-rows",
      kernelUsage: [
        {
          id: "k1",
          source: "upullrparts",
          mode: "headless",
          startedAt: T0 - 10_000,
          endedAt: T0 - 5_000,
        },
      ],
    });
    expect(upullCtx.recordingEnabled).toBeUndefined();

    // Corrupt Kernel ledger -> surfaces kernelUsageError so container fails closed.
    objects.set("kernel-usage/v1/upullrparts/2026-12.json", "{not-json");

    const upullCorrupt = await Effect.runPromise(
      loadAutonomousStartContext({
        runnerKey: "upullrparts",
        day: DAY,
        runId: "auto-upullrparts-2",
        nowMs: T0,
        bucket,
        incrementalSources: new Set(),
        recordingSources: new Set(),
        loadSourceContext: () => Effect.succeed("gzip:upullrparts-rows"),
      }),
    );

    expect(upullCorrupt.sourceContext).toMatchObject({
      data: "gzip:upullrparts-rows",
      kernelUsageError: expect.any(String),
    });

    // AutoRecycler org geos from R2.
    objects.set(
      "autorecycler-org-geo/v1/orgs.json",
      JSON.stringify({
        version: 1,
        updatedAt: T0,
        orgs: [
          {
            orgLookup: "org1",
            lat: 40,
            lng: -80,
            locationName: "Yard 1",
            locationCity: "City",
            state: "Ohio",
            stateAbbr: "OH",
          },
        ],
      }),
    );

    const arCtx = await Effect.runPromise(
      loadAutonomousStartContext({
        runnerKey: "autorecycler",
        day: DAY,
        runId: "auto-autorecycler-1",
        nowMs: T0,
        bucket,
        incrementalSources: new Set(),
        recordingSources: new Set(),
        loadSourceContext: () => Effect.succeed(undefined),
      }),
    );

    expect(arCtx.sourceContext).toEqual({
      data: {
        kind: "autorecycler",
        orgs: [
          {
            orgLookup: "org1",
            lat: 40,
            lng: -80,
            locationName: "Yard 1",
            locationCity: "City",
            state: "Ohio",
            stateAbbr: "OH",
          },
        ],
      },
    });
  });

  test("Bug 2: retries cold-container startRun failures immediately within 60s, logs exact reason, never increments crashes", async () => {
    const store = createMemoryDoStorage();
    let nowMs = T0;
    const sleeps: number[] = [];
    const logs: Array<{ message: unknown; annotations: unknown }> = [];
    let attempts = 0;

    const testLogger = Logger.make(({ message, logLevel }) => {
      logs.push({ message, annotations: logLevel });
    });

    const rt = createAutonomousDoRuntime({
      storage: store.storage,
      now: () => Effect.sync(() => nowMs),
      utcDay: () => DAY,
      enabledRunners: () => ["aero", "byot"],
      queryCommittedRunIds: () => Effect.succeed(new Set<string>()),
      launchRetryWindowMs: LAUNCH_RETRY_WINDOW_MS,
      launchRetryDelaysMs: DEFAULT_LAUNCH_RETRY_DELAYS_MS,
      sleep: (ms) =>
        Effect.sync(() => {
          sleeps.push(ms);
          nowMs += ms;
        }),
      dispatchEffect: (eff) => {
        if (eff.tag !== "StartContainer") return Effect.void;

        attempts += 1;

        if (eff.lease.runnerKey === "aero") {
          if (attempts === 1) return Effect.succeed({ status: 503, text: "container cold boot" });

          if (attempts === 2) return Effect.fail(new Error("connect ECONNREFUSED"));

          return Effect.succeed({ status: 202, text: '{"ok":true}' });
        }

        // byot stays 503 past the entire 60s launch window.
        return Effect.succeed({ status: 503, text: "persistent cold boot failure" });
      },
      reportProvider: () => Effect.void,
    });

    const started = await Effect.runPromise(
      rt.trigger(["aero"], DAY).pipe(Effect.provide(Logger.layer([testLogger]))),
    );

    expect(started.started).toEqual(["aero"]);
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([1_000, 2_000]);
    expect(nowMs - T0).toBe(3_000);
    expect(logs.length).toBeGreaterThanOrEqual(2);

    const snap = await Effect.runPromise(rt.status());
    const aero = snap.runners.find(([k]) => k === "aero")?.[1];
    expect(aero?.tag).toBe("RUNNING");

    if (aero?.tag === "RUNNING") {
      expect(aero.meta.crashes).toBe(0);
      expect(aero.meta.totalCrashes).toBe(0);
      expect(aero.meta.launchTimeouts).toBe(0);
    }

    // Exhausting the 60s window stops retrying within 60s and still never touches crashes.
    const byotStart = nowMs;
    sleeps.length = 0;
    await Effect.runPromise(
      rt.trigger(["byot"], DAY).pipe(Effect.provide(Logger.layer([testLogger]))),
    );

    expect(nowMs - byotStart).toBe(LAUNCH_RETRY_WINDOW_MS);
    const snap2 = await Effect.runPromise(rt.status());
    const byot = snap2.runners.find(([k]) => k === "byot")?.[1];
    expect(byot?.tag).toBe("RUNNING");

    if (byot?.tag === "RUNNING") {
      expect(byot.meta.crashes).toBe(0);
      expect(byot.meta.totalCrashes).toBe(0);
    }
  });

  test("Bug 5: COOLDOWN preserves lastError on failed callback across DO rehydration and surfaces it in GET /status", async () => {
    const store = createMemoryDoStorage();
    const dispatched: CoordinatorEffect[] = [];

    const makeRt = () =>
      createAutonomousDoRuntime({
        storage: store.storage,
        now: () => Effect.succeed(T0),
        utcDay: () => DAY,
        enabledRunners: () => ["aero"],
        queryCommittedRunIds: () => Effect.succeed(new Set<string>()),
        dispatchEffect: (eff) =>
          Effect.sync(() => {
            dispatched.push(eff);
          }),
        reportProvider: () => Effect.void,
      });

    const rt1 = makeRt();
    await Effect.runPromise(rt1.trigger(["aero"], DAY));
    const startEff = dispatched.find((e) => e.tag === "StartContainer");

    if (startEff?.tag !== "StartContainer") throw new Error("expected StartContainer");

    await Effect.runPromise(
      rt1.callback(startEff.lease, {
        kind: "failed",
        error: "HTTP 502 Bad Gateway from upstream",
        cp: `progress/v2/${DAY}/aero/checkpoint.json#2`,
      }),
    );

    // Rehydrate a brand-new DO instance to prove lastError persists in per-runner DO storage.
    const rt2 = makeRt();
    const snap = await Effect.runPromise(rt2.status());

    const status = buildIngestionStatusPayload({
      day: DAY,
      enabled: ["aero"],
      paused: new Set(),
      days: [],
      nowMs: T0 + 1_000,
      lastPublishedAt: new Map(),
      resumableSources: new Set(),
      operatorPasses: null,
      autonomous: snap,
    });

    const aero = status.autonomous?.runners.find(([k]) => k === "aero")?.[1];
    expect(aero?.tag).toBe("COOLDOWN");

    if (aero?.tag === "COOLDOWN") {
      expect(aero.meta.fails).toBe(1);
      expect(aero.lastError).toBe("HTTP 502 Bad Gateway from upstream");
    }
  });

  test("Bug 1 + Bug 3 PGlite E2E: multi-part urgiis:eagle manifest publishes through DO runtime to PUBLISHED and persists peakRssBytes/peakRssMiB in RunDiagnostics", async () => {
    const clientLayer = PgliteClient.layer({});
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;

        yield* seedSourceCensusBaseline({
          source: "urgiis",
          runId: "seed-urgiis-prev",
          publishedAt: Date.now() - 86_400_000,
          accepted: 500,
          sha256: "e".repeat(64),
          yards: [{ code: "eagle-martinsburg", accepted: 500 }],
        });

        const bucket = createMemoryBucket();
        const store = createMemoryDoStorage();
        const diagnostics: RunDiagnostics[] = [];
        const sql = yield* SqlClient.SqlClient;
        let nowMs = T0;

        const eagleYard = makeYard("urgiis", "eagle-martinsburg");

        let doRt: ReturnType<typeof createAutonomousDoRuntime> | null = null;

        const rt = createAutonomousDoRuntime({
          storage: store.storage,
          bucket: bucket.bucket,
          now: () => Effect.sync(() => nowMs),
          utcDay: () => today,
          enabledRunners: () => ["urgiis:eagle"],
          queryCommittedRunIds: () =>
            queryAutonomousCommittedRunIds().pipe(Effect.provideService(SqlClient.SqlClient, sql)),
          dispatchEffect: (eff) => {
            if (eff.tag !== "StartPublish") return Effect.void;

            return publishAutonomousManifest({
              permit: eff.permit,
              bucket: bucket.bucket,
              onDiagnostics: (d) =>
                Effect.sync(() => {
                  diagnostics.push(d);
                }),
            }).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.flatMap((outcome) => {
                expect(outcome).toMatchObject({ kind: "published" });

                return doRt ? doRt.publishResult(eff.permit, outcome) : Effect.void;
              }),
            );
          },
          reportProvider: () => Effect.void,
        });

        doRt = rt;

        const trig = yield* rt.trigger(["urgiis:eagle"], today);
        expect(trig.started).toEqual(["urgiis:eagle"]);

        const snap1 = yield* rt.status();
        const running = snap1.runners.find(([k]) => k === "urgiis:eagle")?.[1];

        if (running?.tag !== "RUNNING") throw new Error("expected urgiis:eagle RUNNING");

        const runId = running.lease.runId;
        const pfx = `progress/v2/${today}/urgiis:eagle`;
        const partKeys: string[] = [];

        // Stage 3 R2 parts totaling 500 Eagle cars (crossing multi-chunk boundary) + manifest with peak RSS.
        for (let p = 0; p < 3; p += 1) {
          const start = p * 170;
          const count = p === 2 ? 160 : 170;

          const vehicles: CensusVehicle[] = Array.from({ length: count }, (_, i) =>
            makeVehicle("urgiis", "eagle-martinsburg", "4HGCM826", start + i + 1),
          );

          const partKey = `${pfx}/parts/${runId}-p${p}.json`;
          partKeys.push(partKey);

          const chunk: ChunkResponse = {
            source: "urgiis",
            status: "paused",
            terminal: false,
            cursor: null,
            pagesProcessed: 1,
            raw: vehicles.length,
            processed: vehicles.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles,
            yards: p === 0 ? [eagleYard] : [],
            observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
            errors: [],
          };

          bucket.putText(partKey, JSON.stringify(chunk));
        }

        const manifestKey = `${pfx}/complete-${runId}.json`;

        bucket.putText(
          manifestKey,
          JSON.stringify({
            version: 1,
            runnerKey: "urgiis:eagle",
            source: "urgiis",
            day: today,
            runId,
            parts: partKeys,
            cursor: { source: "urgiis", phase: "complete" },
            checkpointStatePath: `terminal-checkpoint-state/v1/urgiis:eagle/${runId}/final.json.gz`,
            peakRssBytes: 220 * 1_048_576,
            peakRssMiB: 220,
          }),
        );

        nowMs += 10_000;
        const ack = yield* rt.callback(running.lease, { kind: "complete", manifest: manifestKey });
        expect(ack.ok).toBe(true);

        yield* rt.alarm();

        const snapDone = yield* rt.status();
        const published = snapDone.runners.find(([k]) => k === "urgiis:eagle")?.[1];
        expect(published?.tag).toBe("PUBLISHED");

        if (published?.tag === "PUBLISHED") expect(published.accepted).toBe(500);

        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]?.peakRssBytes).toBe(220 * 1_048_576);
        expect(diagnostics[0]?.peakRssMiB).toBe(220);
        expect(diagnostics[0]?.outcome).toBe("published");
        expect(bucket.objects.has("terminal-cursor/v1/urgiis:eagle.json")).toBe(true);
      }).pipe(Effect.provide(clientLayer)),
    );
  }, 60_000);
});

/**
 * Mirrors Alchemy's `Platform.ts` init-phase `ConfigProvider` interceptor that
 * `DurableObject.ts` captures into `services` and `DurableObjectBridge.ts`
 * layers over `WorkerBridge`'s `built.context` for every DO method/alarm.
 */
function createAlchemyDoInterceptingConfigLayer(
  env: Cloudflare.Workers.WorkerEnvironment["Service"],
): Layer.Layer<never> {
  const workerBridgeProvider = ConfigProvider.orElse(
    ConfigProvider.fromUnknown({ ALCHEMY_PHASE: "runtime" }),
    reifyBoundConfigProvider(ConfigProvider.fromUnknown(env), env),
  );

  const doInterceptingProvider = ConfigProvider.make((path) =>
    Effect.gen(function* () {
      const key = sanitizeKey(path.map((segment) => String(segment)).join("_"));
      const node = yield* workerBridgeProvider.load(path);
      const raw = env[key];

      const unpacked = Schema.is(Schema.String)(raw)
        ? unpackEnvValue<string | Redacted.Redacted<string>>(raw)
        : undefined;

      if (unpacked) {
        return ConfigProvider.makeValue(
          Redacted.isRedacted(unpacked) ? Redacted.value(unpacked) : unpacked,
        );
      }

      return node;
    }),
  );

  return ConfigProvider.layer(doInterceptingProvider);
}

function createCombinedMemoryBucket() {
  const mem = createMemoryBucket();

  const bucket: HandoffBucket & StreamingAutonomousBucket = {
    put: <Err = never>(
      key: string,
      value: string | Uint8Array | Stream.Stream<Uint8Array, Err>,
      opts?: {
        readonly contentLength?: number;
        readonly httpMetadata?: { readonly contentType?: string };
      },
    ) => {
      if (Schema.is(Schema.String)(value)) {
        mem.putText(key, value, opts?.httpMetadata?.contentType ?? "application/json");

        return Effect.void;
      }

      if (value instanceof Uint8Array) {
        mem.objects.set(key, {
          bytes: value,
          contentType: opts?.httpMetadata?.contentType ?? "application/octet-stream",
        });

        return Effect.void;
      }

      return mem.bucket.put(key, value, {
        contentLength: opts?.contentLength ?? 0,
        ...(opts?.httpMetadata ? { httpMetadata: opts.httpMetadata } : undefined),
      });
    },
    get: (key) => mem.bucket.get(key),
    delete: (keys) =>
      Effect.forEach(Array.isArray(keys) ? keys : [keys], (k) => mem.bucket.delete(k), {
        discard: true,
      }),
    list: (opts) =>
      Effect.sync(() => ({
        objects: [...mem.objects.keys()].flatMap((key) =>
          !opts?.prefix || key.startsWith(opts.prefix) ? [{ key }] : [],
        ),
        truncated: false,
      })),
  };

  return { objects: mem.objects, putText: mem.putText, bucket };
}

const emptyAutonomousStores = {
  saveCensus: publishSourceCensus,
  checkpointStateStore: {
    load: () => Effect.succeed({ status: "missing" as const }),
    save: () => Effect.void,
  },
  kernelUsageStore: {
    load: () => Effect.succeed({ status: "found" as const, entries: [] }),
    merge: () => Effect.void,
    reserve: () => Effect.void,
  },
  autorecyclerOrgGeoStore: {
    load: () => Effect.succeed([]),
    merge: () => Effect.void,
  },
  weberbrothersDetailCacheStore: {
    load: () => Effect.succeed({ status: "found" as const, entries: {} }),
    merge: () => Effect.void,
  },
  yardDropGuardStore: {
    load: () => Effect.succeed({}),
    save: () => Effect.void,
  },
  onPublished: () => Effect.void,
  onDiagnostics: () => Effect.void,
  onTerminalCursor: () => Effect.succeed(true),
};

describe("AutonomousCoordinatorDO workerEnvConfigLayer parity and fake Better Stack publish", () => {
  test("every config read by AutonomousCoordinatorDO parses identically in scheduled/fetch and DurableObject.make contexts", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
    const containerSecret = "123456789012";
    const betterStackApiToken = "998877665544";
    const workerUrl = "https://junkyard-index-daily-ingestion-pr-1282.augusdogus.workers.dev";

    const providersJson = JSON.stringify({
      speedys: {
        resourceId: 9042661,
        heartbeatUrl: "https://uptime.betterstack.com/api/v1/heartbeat/speedys-hb-secret",
      },
    });

    const workerEnv: Cloudflare.Workers.WorkerEnvironment["Service"] = {
      AUTONOMOUS_CONTAINER_SOURCES: "speedys",
      INGESTION_CONTAINER_SECRET: containerSecret,
      INGESTION_RECORDING_SOURCES: "speedys",
      INGESTION_WORKER_URL: workerUrl,
      BETTERSTACK_PROVIDERS: providersJson,
      BETTERSTACK_API_TOKEN: betterStackApiToken,
      BETTERSTACK_STATUS_PAGE_ID: "239393",
      HANDOFF_SNAPSHOTS: { kind: "non-string-r2-binding" },
    };

    const brokenDoConfigLayer = createAlchemyDoInterceptingConfigLayer(workerEnv);

    const scheduledConfigLayer = ConfigProvider.layer(
      ConfigProvider.orElse(
        ConfigProvider.fromUnknown({ ALCHEMY_PHASE: "runtime" }),
        reifyBoundConfigProvider(ConfigProvider.fromUnknown(workerEnv), workerEnv),
      ),
    );

    // 1. Reproduce the raw Alchemy DO interceptor bug for JSON and numeric configs.
    for (const [label, cfg] of [
      [
        "BETTERSTACK_PROVIDERS",
        Effect.asVoid(Config.option(Config.Redacted("BETTERSTACK_PROVIDERS"))),
      ],
      [
        "BETTERSTACK_STATUS_PAGE_ID",
        Effect.asVoid(Config.option(Config.String("BETTERSTACK_STATUS_PAGE_ID"))),
      ],
      [
        "BETTERSTACK_API_TOKEN",
        Effect.asVoid(Config.option(Config.Redacted("BETTERSTACK_API_TOKEN"))),
      ],
      [
        "INGESTION_CONTAINER_SECRET",
        Effect.asVoid(Config.option(Config.Redacted("INGESTION_CONTAINER_SECRET"))),
      ],
    ] as const) {
      const exit = await Effect.runPromiseExit(cfg.pipe(Effect.provide(brokenDoConfigLayer)));

      expect(Exit.isFailure(exit)).toBe(true);

      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toMatch(
          new RegExp(`Expected string\\s+at \\["${label}"\\]`, "u"),
        );
      }
    }

    const clientLayer = PgliteClient.layer();

    const { brokenDoCalls, scheduledCapture, doCapture } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const runTrigger = (mode: "broken_do" | "scheduled" | "do") =>
          Effect.gen(function* () {
            const startCalls: Array<{ readonly auth: string; readonly body: string }> = [];
            const { storage } = createMemoryDoStorage();
            const { bucket } = createCombinedMemoryBucket();

            const runtimeConfigLayer = mode === "do" ? yield* workerEnvConfigLayer : Layer.empty;

            const rt = yield* createAutonomousCoordinatorDo(
              {
                storage,
                bucket,
                database: dbLayer,
                autoSlotFor: () => ({
                  startRun: (body, auth) =>
                    Effect.sync(() => {
                      startCalls.push({ auth, body });

                      return { status: 202, text: "accepted" };
                    }),
                  checkpointAndStop: () => Effect.succeed({ status: 200, text: "ok" }),
                  destroy: () => Effect.void,
                }),
                publishHooks: emptyAutonomousStores,
                now: () => Effect.succeed(T0),
                leaseFactory: (runnerKey, day, startedAt) => ({
                  runnerKey,
                  day,
                  startedAt,
                  runId: "run-parity-1",
                  leaseToken: "lease-parity-1",
                }),
              },
              runtimeConfigLayer,
            );

            const trig = yield* rt.trigger(["speedys"], today);

            return { started: trig.started, startCalls };
          }).pipe(
            Effect.provideService(Cloudflare.WorkerEnvironment, workerEnv),
            Effect.provide(mode === "scheduled" ? scheduledConfigLayer : brokenDoConfigLayer),
          );

        const brokenDoCalls = yield* runTrigger("broken_do");
        const scheduledCapture = yield* runTrigger("scheduled");
        const doCapture = yield* runTrigger("do");

        return { brokenDoCalls, scheduledCapture, doCapture };
      }).pipe(Effect.provide(clientLayer)),
    );

    // Without workerEnvConfigLayer, all-digit INGESTION_CONTAINER_SECRET fails in DO context and silently skips startRun.
    expect(brokenDoCalls.startCalls).toHaveLength(0);

    // With workerEnvConfigLayer, DO context matches scheduled/fetch context byte-for-byte.
    expect(doCapture.started).toEqual(["speedys"]);
    expect(doCapture.startCalls).toHaveLength(1);
    expect(doCapture.startCalls).toEqual(scheduledCapture.startCalls);
    expect(doCapture.startCalls[0]?.auth).toBe(`Bearer ${containerSecret}`);

    const StartRunPayload = Schema.Struct({
      source: Schema.String,
      workerUrl: Schema.String,
      recordingEnabled: Schema.optionalKey(Schema.Boolean),
    });

    const parsedBody = Schema.decodeUnknownSync(Schema.fromJsonString(StartRunPayload))(
      doCapture.startCalls[0]?.body ?? "{}",
    );

    expect(parsedBody.source).toBe("speedys");
    expect(parsedBody.workerUrl).toBe(workerUrl);
    expect(parsedBody.recordingEnabled).toBe(true);

    // Also verify Alchemy auto-bound Redacted marker unwrapping through workerEnvConfigLayer.
    const markerEnv: Cloudflare.Workers.WorkerEnvironment["Service"] = {
      BETTERSTACK_PROVIDERS: packEnvValue(Redacted.make(providersJson)),
      BETTERSTACK_STATUS_PAGE_ID: packEnvValue(Redacted.make("239393")),
      INGESTION_CONTAINER_SECRET: packEnvValue(Redacted.make(containerSecret)),
    };

    const markerDecoded = await Effect.runPromise(
      Effect.gen(function* () {
        const restored = yield* workerEnvConfigLayer;

        return yield* Effect.all([
          Config.option(Config.Redacted("BETTERSTACK_PROVIDERS")),
          Config.option(Config.String("BETTERSTACK_STATUS_PAGE_ID")),
          Config.option(Config.Redacted("INGESTION_CONTAINER_SECRET")),
        ]).pipe(Effect.provide(restored));
      }).pipe(
        Effect.provideService(Cloudflare.WorkerEnvironment, markerEnv),
        Effect.provide(createAlchemyDoInterceptingConfigLayer(markerEnv)),
      ),
    );

    expect(Option.isSome(markerDecoded[0])).toBe(true);

    if (Option.isSome(markerDecoded[0]))
      expect(Redacted.value(markerDecoded[0].value)).toBe(providersJson);

    expect(Option.getOrUndefined(markerDecoded[1])).toBe("239393");
    expect(Option.isSome(markerDecoded[2])).toBe(true);

    if (Option.isSome(markerDecoded[2]))
      expect(Redacted.value(markerDecoded[2].value)).toBe(containerSecret);
  }, 60_000);

  test("fake Better Stack publish test: AutonomousCoordinatorDO publishes and fires heartbeat + status report HTTP calls from DO context without ConfigError", async () => {
    const bsRequests: Array<{
      readonly method: string;
      readonly pathWithQuery: string;
      readonly authorization: string | null;
      readonly body: string;
    }> = [];

    const fakeBetterStack = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        const body = req.method === "POST" ? await req.text() : "";

        bsRequests.push({
          method: req.method,
          pathWithQuery: `${u.pathname}${u.search}`,
          authorization: req.headers.get("authorization"),
          body,
        });

        if (req.method === "HEAD" && u.pathname === "/api/v1/heartbeat/speedys-hb-secret") {
          return new Response(null, { status: 200 });
        }

        if (req.method === "GET" && u.pathname === "/api/v2/status-pages/239393/status-reports") {
          return Response.json({
            data: [
              {
                id: "rep-42",
                attributes: {
                  affected_resources: [{ status_page_resource_id: 9042661, status: "degraded" }],
                },
              },
            ],
          });
        }

        if (
          req.method === "POST" &&
          u.pathname === "/api/v2/status-pages/239393/status-reports/rep-42/status-updates"
        ) {
          return Response.json({ data: { id: "upd-1" } }, { status: 201 });
        }

        return new Response("not found", { status: 404 });
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${String(fakeBetterStack.port)}`;
      const containerSecret = "123456789012";
      const betterStackApiToken = "998877665544";
      const workerUrl = "https://junkyard-index-daily-ingestion-pr-1282.augusdogus.workers.dev";

      const providersJson = JSON.stringify({
        speedys: {
          resourceId: 9042661,
          heartbeatUrl: `${baseUrl}/api/v1/heartbeat/speedys-hb-secret`,
        },
      });

      const workerEnv: Cloudflare.Workers.WorkerEnvironment["Service"] = {
        AUTONOMOUS_CONTAINER_SOURCES: "speedys",
        INGESTION_CONTAINER_SECRET: containerSecret,
        INGESTION_RECORDING_SOURCES: "speedys",
        INGESTION_WORKER_URL: workerUrl,
        BETTERSTACK_PROVIDERS: providersJson,
        BETTERSTACK_API_TOKEN: betterStackApiToken,
        BETTERSTACK_STATUS_PAGE_ID: "239393",
        HANDOFF_SNAPSHOTS: { kind: "non-string-r2-binding" },
      };

      const brokenDoConfigLayer = createAlchemyDoInterceptingConfigLayer(workerEnv);

      const betterStackFetch: BetterStackFetch = (url, init) => {
        const target = url.startsWith("https://uptime.betterstack.com")
          ? `${baseUrl}${url.slice("https://uptime.betterstack.com".length)}`
          : url;

        return fetch(target, init);
      };

      const warnings: string[] = [];

      const warningLogger = Logger.make(({ logLevel, message, cause }) => {
        if (logLevel !== "Info" && logLevel !== "Debug" && logLevel !== "Trace") {
          warnings.push(`[${String(logLevel)}] ${String(message)} ${String(cause)}`);
        }
      });

      const clientLayer = PgliteClient.layer({});
      let nowMs = Date.now();

      const today = Schema.decodeUnknownSync(IngestionDay)(
        new Date(nowMs).toISOString().slice(0, 10),
      );

      const startCalls: Array<{ readonly auth: string; readonly body: string }> = [];
      const savedBy: string[] = [];
      const diagnostics: RunDiagnostics[] = [];

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* setupSchema;

          yield* seedSourceCensusBaseline({
            source: "speedys",
            runId: "seed-speedys-prev",
            publishedAt: nowMs - 86_400_000,
            accepted: 5,
            sha256: "a".repeat(64),
            yards: [{ code: "speedys-main", accepted: 5 }],
          });

          const sql = yield* SqlClient.SqlClient;
          const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
          const { storage } = createMemoryDoStorage();
          const memBucket = createCombinedMemoryBucket();

          const runtimeConfigLayer = yield* workerEnvConfigLayer;

          const rt = yield* createAutonomousCoordinatorDo(
            {
              storage,
              bucket: memBucket.bucket,
              database: dbLayer,
              autoSlotFor: () => ({
                startRun: (body, auth) =>
                  Effect.sync(() => {
                    startCalls.push({ auth, body });

                    return { status: 202, text: "accepted" };
                  }),
                checkpointAndStop: () => Effect.succeed({ status: 200, text: "ok" }),
                destroy: () => Effect.void,
              }),
              publishHooks: {
                ...emptyAutonomousStores,
                saveCensus: (identity, options) => {
                  savedBy.push(identity.source);

                  return publishSourceCensus(identity, options);
                },
                onDiagnostics: (d) =>
                  Effect.sync(() => {
                    diagnostics.push(d);
                  }),
              },
              now: () => Effect.sync(() => nowMs),
              betterStackFetch,
            },
            runtimeConfigLayer,
          );

          const trig = yield* rt.trigger(["speedys"], today);
          expect(trig.started).toEqual(["speedys"]);
          expect(startCalls).toHaveLength(1);
          expect(startCalls[0]?.auth).toBe(`Bearer ${containerSecret}`);

          const snapRunning = yield* rt.status();
          const running = snapRunning.runners.find(([k]) => k === "speedys")?.[1];

          if (running?.tag !== "RUNNING") throw new Error("expected speedys RUNNING");

          const runId = running.lease.runId;
          const pfx = `progress/v2/${today}/speedys`;
          const partKey = `${pfx}/parts/${runId}-p0.json`;
          const manifestKey = `${pfx}/complete-${runId}.json`;

          const yard = makeYard("speedys", "speedys-main");

          const vehicles: CensusVehicle[] = Array.from({ length: 5 }, (_, i) =>
            makeVehicle("speedys", "speedys-main", "1HGCM826", i + 1),
          );

          const chunk: ChunkResponse = {
            source: "speedys",
            status: "complete",
            terminal: true,
            cursor: null,
            pagesProcessed: 1,
            raw: vehicles.length,
            processed: vehicles.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles,
            yards: [yard],
            observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
            errors: [],
          };

          memBucket.putText(partKey, JSON.stringify(chunk));
          memBucket.putText(
            manifestKey,
            JSON.stringify({
              version: 1,
              runnerKey: "speedys",
              source: "speedys",
              day: today,
              runId,
              parts: [partKey],
              cursor: null,
              peakRssBytes: 96 * 1_048_576,
              peakRssMiB: 96,
            }),
          );

          nowMs += 5_000;

          const ack = yield* rt.callback(running.lease, {
            kind: "complete",
            manifest: manifestKey,
          });

          expect(ack.ok).toBe(true);

          // Alarm runs publishAutonomousManifest + publishResult + reportBetterStackStatus inside DO context.
          yield* rt.alarm();

          const snapDone = yield* rt.status();
          const published = snapDone.runners.find(([k]) => k === "speedys")?.[1];
          expect(savedBy).toEqual(["speedys"]);
          expect({ published, warnings, diagnostics }).toEqual({
            published: expect.objectContaining({ tag: "PUBLISHED", accepted: 5 }),
            warnings: [],
            diagnostics: expect.anything(),
          });
        }).pipe(
          Effect.provide(clientLayer),
          Effect.provide(Logger.layer([warningLogger])),
          Effect.provideService(Cloudflare.WorkerEnvironment, workerEnv),
          Effect.provide(brokenDoConfigLayer),
        ),
      );

      expect(warnings.filter((w) => /Better Stack|ConfigError|Expected string/iu.test(w))).toEqual(
        [],
      );

      expect(
        bsRequests.map(({ method, pathWithQuery, authorization }) => ({
          method,
          pathWithQuery,
          authorization,
        })),
      ).toEqual([
        {
          method: "HEAD",
          pathWithQuery: "/api/v1/heartbeat/speedys-hb-secret",
          authorization: null,
        },
        {
          method: "GET",
          pathWithQuery: "/api/v2/status-pages/239393/status-reports?per_page=50",
          authorization: `Bearer ${betterStackApiToken}`,
        },
        {
          method: "POST",
          pathWithQuery: "/api/v2/status-pages/239393/status-reports/rep-42/status-updates",
          authorization: `Bearer ${betterStackApiToken}`,
        },
      ]);

      const StatusUpdatePayload = Schema.Struct({
        affected_resources: Schema.Array(
          Schema.Struct({
            status_page_resource_id: Schema.String,
            status: Schema.String,
          }),
        ),
      });

      const resolvePayload = Schema.decodeUnknownSync(Schema.fromJsonString(StatusUpdatePayload))(
        bsRequests[2]?.body ?? "{}",
      );

      expect(resolvePayload.affected_resources).toEqual([
        { status_page_resource_id: "9042661", status: "resolved" },
      ]);
    } finally {
      await fakeBetterStack.stop(true);
    }
  }, 60_000);
});

describe("PR #1282 Opus A/B P1 and P2 regression suite", () => {
  const makeTestPermit = (p: {
    readonly runnerKey: AutonomousRunnerKey;
    readonly runId: string;
    readonly manifest: string;
    readonly day?: typeof IngestionDay.Type;
    readonly attempt?: number;
    readonly planStartedAt?: number;
    readonly republish?: boolean;
  }): PublishPermit => {
    // SAFETY: unit-test helper constructing a PublishPermit for a staged test manifest.
    return p as PublishPermit;
  };

  test("P1 #2 + P1 #3 + P1 #4 + P1 #8 + P2 #2 + P2 #3 + P2 #5 PGlite E2E: publish retries, UTC midnight crossing, URG tenant isolation, URG checkpointStatePath day-2 reload, scoped manifest rejection, streaming progressStore, and webhook hooks", async () => {
    const clientLayer = PgliteClient.layer();
    const nowMs = Date.now();

    const today = Schema.decodeUnknownSync(IngestionDay)(
      new Date(nowMs).toISOString().slice(0, 10),
    );

    const yesterday = Schema.decodeUnknownSync(IngestionDay)(
      new Date(nowMs - 86_400_000).toISOString().slice(0, 10),
    );

    const fiveDaysAgo = Schema.decodeUnknownSync(IngestionDay)(
      new Date(nowMs - 5 * 86_400_000).toISOString().slice(0, 10),
    );

    const baselineAt = nowMs - 2 * 86_400_000;

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;
        const { objects, putText, bucket } = createCombinedMemoryBucket();

        // Track streaming R2 part writes/deletes to verify 128 MiB DO memory safety (P2 #3).
        const streamedKeysWritten: string[] = [];
        const streamedKeysDeleted: string[] = [];

        // SAFETY: wraps bucket.put to record streamed part keys without changing its overloaded signature.
        const trackedPut = ((...args: Parameters<typeof bucket.put>) => {
          const [key] = args;

          if (key.includes("/parts/") && !key.includes("-p")) streamedKeysWritten.push(key);

          return bucket.put(...args);
        }) as typeof bucket.put;

        const trackedBucket: HandoffBucket & StreamingAutonomousBucket = {
          ...bucket,
          put: trackedPut,
          delete: (keys: string | readonly string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];

            for (const k of list) {
              if (k.includes("/parts/")) streamedKeysDeleted.push(k);
            }

            return Effect.forEach(list, (k) => bucket.delete(k)).pipe(Effect.asVoid);
          },
        };

        // --- P1 #2a: Transient missing R2 part on attempt 1 retries IMMEDIATELY on attempt 2 (not blocked by 2h RETRY_DELAY_MS) and succeeds! ---
        yield* seedSourceCensusBaseline({
          source: "aero",
          runId: "seed-aero-p1-2",
          publishedAt: baselineAt,
          accepted: 50,
          sha256: "1".repeat(64),
          yards: [{ code: "aero-main", accepted: 50 }],
        });

        const aeroRunId = `auto-aero-${today}-retry1`;
        const aeroPart0 = `progress/v2/${today}/aero/parts/${aeroRunId}-p0.json`;
        const aeroPart1 = `progress/v2/${today}/aero/parts/${aeroRunId}-p1.json`;
        const aeroManifest = `progress/v2/${today}/aero/complete-${aeroRunId}.json`;
        const aeroYard = makeYard("aero", "aero-main");

        const aeroV0 = Array.from({ length: 25 }, (_, i) =>
          makeVehicle("aero", "aero-main", "1HGCM100", i + 1),
        );

        const aeroV1 = Array.from({ length: 25 }, (_, i) =>
          makeVehicle("aero", "aero-main", "1HGCM200", i + 1),
        );

        const makeChunk = (
          source: IngestionSource,
          vehicles: CensusVehicle[],
          yards: CensusYard[],
        ): ChunkResponse => ({
          source,
          status: "paused",
          terminal: false,
          cursor: null,
          pagesProcessed: 1,
          raw: vehicles.length,
          processed: vehicles.length,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles,
          yards,
          observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
          errors: [],
        });

        putText(aeroPart0, JSON.stringify(makeChunk("aero", aeroV0, [aeroYard])));
        // Intentionally omit aeroPart1 on attempt 1 -> transient missing part error!
        putText(
          aeroManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "aero",
            source: "aero",
            day: today,
            runId: aeroRunId,
            parts: [aeroPart0, aeroPart1],
            cursor: { done: true },
          }),
        );

        const aeroPermit1 = makeTestPermit({
          runnerKey: "aero",
          runId: aeroRunId,
          manifest: aeroManifest,
          day: today,
          attempt: 1,
        });

        const failAttempt1 = yield* publishAutonomousManifest({
          permit: aeroPermit1,
          bucket: trackedBucket,
        });

        expect(failAttempt1.kind).toBe("held_failed");

        // Now part 1 becomes available; immediate retry (attempt 2, < 2h!) MUST succeed instead of returning not_due!
        putText(aeroPart1, JSON.stringify(makeChunk("aero", aeroV1, [])));

        const aeroPermit2 = makeTestPermit({
          runnerKey: "aero",
          runId: aeroRunId,
          manifest: aeroManifest,
          day: today,
          attempt: 2,
        });

        const okAttempt2 = yield* publishAutonomousManifest({
          permit: aeroPermit2,
          bucket: trackedBucket,
        });

        expect(okAttempt2).toEqual({ kind: "published", accepted: 50 });
        // P2 #3: streaming progressStore wrote temporary streamed parts to R2 and deleted them on publish.
        expect(streamedKeysWritten.length).toBeGreaterThan(0);
        expect(streamedKeysDeleted).toEqual(expect.arrayContaining(streamedKeysWritten));

        // --- P1 #2b: Coordinator restart mid-publish (last_completed_at IS NULL < 20m) retries cleanly on attempt 2, while concurrent attempt 1 is still blocked! ---
        yield* seedSourceCensusBaseline({
          source: "mccauley",
          runId: "seed-mccauley-p1-2b",
          publishedAt: baselineAt,
          accepted: 25,
          sha256: "2".repeat(64),
          yards: [{ code: "mccauley-1", accepted: 25 }],
        });

        const mccauleyRunId = `auto-mccauley-${today}-crash1`;
        const mccauleyPart0 = `progress/v2/${today}/mccauley/parts/${mccauleyRunId}-p0.json`;
        const mccauleyManifest = `progress/v2/${today}/mccauley/complete-${mccauleyRunId}.json`;

        const mccauleyV = Array.from({ length: 25 }, (_, i) =>
          makeVehicle("mccauley", "mccauley-1", "2HGCM100", i + 1),
        );

        putText(
          mccauleyPart0,
          JSON.stringify(makeChunk("mccauley", mccauleyV, [makeYard("mccauley", "mccauley-1")])),
        );
        putText(
          mccauleyManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "mccauley",
            source: "mccauley",
            day: today,
            runId: mccauleyRunId,
            parts: [mccauleyPart0],
            cursor: null,
          }),
        );

        // Simulate attempt 1 claiming the row and crashing mid-publish (last_completed_at IS NULL, 1s ago).
        const claimed = yield* recordAttemptStart({
          source: "mccauley",
          day: today,
          runId: mccauleyRunId,
          startedAt: nowMs - 1_000,
          autonomousClaim: { kind: "single", isRetry: false },
        });

        expect(claimed).not.toBeNull();

        // A concurrent duplicate attempt 1 MUST still be blocked (not_due)!
        const dupAttempt1 = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "mccauley",
            runId: mccauleyRunId,
            manifest: mccauleyManifest,
            day: today,
            attempt: 1,
          }),
          bucket: trackedBucket,
        });

        expect(dupAttempt1.kind).toBe("held_failed");
        expect("error" in dupAttempt1 ? dupAttempt1.error : "").toContain("not_due");

        // Coordinator restart retry (attempt 2) bypasses the 20m stale lock for the same runId and SUCCEEDS!
        const retryAfterRestart = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "mccauley",
            runId: mccauleyRunId,
            manifest: mccauleyManifest,
            day: today,
            attempt: 2,
          }),
          bucket: trackedBucket,
        });

        expect(retryAfterRestart).toEqual({ kind: "published", accepted: 25 });

        // --- P1 #3 + R2-B P1 #2: Multi-part UTC midnight crossing (2 parts from yesterday publish cleanly after midnight today!) ---
        yield* seedSourceCensusBaseline({
          source: "kodak",
          runId: "seed-kodak-prev",
          publishedAt: baselineAt,
          accepted: 25,
          sha256: "3".repeat(64),
          yards: [{ code: "kodak-1", accepted: 25 }],
        });

        const kdRunId = `auto-kodak-${yesterday}-mid`;
        const kdPart0 = `progress/v2/${yesterday}/kodak/parts/${kdRunId}-p0.json`;
        const kdPart1 = `progress/v2/${yesterday}/kodak/parts/${kdRunId}-p1.json`;
        const kdManifest = `progress/v2/${yesterday}/kodak/complete-${kdRunId}.json`;

        const kdV = Array.from({ length: 25 }, (_, i) =>
          makeVehicle("kodak", "kodak-1", "3HGCM100", i + 1),
        );

        putText(
          kdPart0,
          JSON.stringify(makeChunk("kodak", kdV.slice(0, 12), [makeYard("kodak", "kodak-1")])),
        );
        putText(kdPart1, JSON.stringify(makeChunk("kodak", kdV.slice(12), [])));
        putText(
          kdManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "kodak",
            source: "kodak",
            day: yesterday,
            runId: kdRunId,
            parts: [kdPart0, kdPart1],
            cursor: null,
          }),
        );

        const midnightRes = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "kodak",
            runId: kdRunId,
            manifest: kdManifest,
            day: yesterday,
            attempt: 1,
          }),
          bucket: trackedBucket,
        });

        expect(midnightRes).toEqual({ kind: "published", accepted: 25 });

        // A manifest older than grace window (5 days ago) MUST still fail as not_due.
        const staleRunId = `auto-kodak-${fiveDaysAgo}-old`;
        const stalePart = `progress/v2/${fiveDaysAgo}/kodak/parts/${staleRunId}-p0.json`;
        const staleManifest = `progress/v2/${fiveDaysAgo}/kodak/complete-${staleRunId}.json`;
        putText(stalePart, JSON.stringify(makeChunk("kodak", kdV, [makeYard("kodak", "kodak-1")])));
        putText(
          staleManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "kodak",
            source: "kodak",
            day: fiveDaysAgo,
            runId: staleRunId,
            parts: [stalePart],
            cursor: null,
          }),
        );

        const staleRes = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "kodak",
            runId: staleRunId,
            manifest: staleManifest,
            day: fiveDaysAgo,
            attempt: 1,
          }),
          bucket: trackedBucket,
        });

        expect(staleRes.kind).toBe("held_failed");
        expect("error" in staleRes ? staleRes.error : "").toContain("not_due");

        // --- P1 #4 + P1 #8 + P2 #5: Rejected URG eagle does NOT block healthy sibling linders,
        //     yard_drop_preserved + source_exhausted hooks fire, AND URG checkpointStatePath with `:` round-trips to Day 2! ---
        yield* seedSourceCensusBaseline({
          source: "urgiis",
          runId: "seed-urgiis-iso",
          publishedAt: baselineAt,
          accepted: 1_600,
          sha256: "4".repeat(64),
          yards: [
            { code: "eagle-martinsburg", accepted: 500 },
            { code: "linders", accepted: 1_100 },
          ],
        });

        const dropAlerts: string[] = [];
        const terminalFailures: string[] = [];

        // 1. urgiis:eagle drops from 500 -> 5 cars -> REJECTED (sets validation_rejected = true on urgiis row!)
        const eagleRunId = `auto-urgiis_eagle-${today}-rej`;
        const eaglePart = `progress/v2/${today}/urgiis:eagle/parts/${eagleRunId}-p0.json`;
        const eagleManifest = `progress/v2/${today}/urgiis:eagle/complete-${eagleRunId}.json`;

        const eagleV = Array.from({ length: 5 }, (_, i) =>
          makeVehicle("urgiis", "eagle-martinsburg", "4HGCM100", i + 1),
        );

        putText(
          eaglePart,
          JSON.stringify(makeChunk("urgiis", eagleV, [makeYard("urgiis", "eagle-martinsburg")])),
        );
        putText(
          eagleManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "urgiis:eagle",
            source: "urgiis",
            day: today,
            runId: eagleRunId,
            parts: [eaglePart],
            cursor: null,
          }),
        );

        const eagleRes = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "urgiis:eagle",
            runId: eagleRunId,
            manifest: eagleManifest,
            day: today,
            attempt: 1,
          }),
          bucket: trackedBucket,
          onYardDropPreserved: (a) =>
            Effect.sync(() => {
              dropAlerts.push(`${a.source}:${a.yard}`);
            }),
          onTerminalFailure: (f) =>
            Effect.sync(() => {
              terminalFailures.push(`${f.source}:${f.status}`);
            }),
        });

        expect(eagleRes.kind).toBe("rejected");
        expect(dropAlerts).toEqual(["urgiis:eagle-martinsburg"]);
        expect(terminalFailures).toEqual(["urgiis:rejected"]);

        // Confirm Postgres row currently has validation_rejected = true and published = false.
        const rejectedRow = yield* sql<{ published: boolean; validation_rejected: boolean }>`
          SELECT published, validation_rejected FROM inventory.ingestion_source_day
          WHERE source = 'urgiis' AND day = ${today}::date
        `;

        expect(rejectedRow[0]).toEqual({ published: false, validation_rejected: true });

        // 2. Healthy sibling urgiis:linders publishes immediately with terminal checkpointStatePath containing `:`!
        const lindersRunId = `auto-urgiis_linders-${today}-ok`;
        const lindersPart = `progress/v2/${today}/urgiis:linders/parts/${lindersRunId}-p0.json`;
        const lindersManifest = `progress/v2/${today}/urgiis:linders/complete-${lindersRunId}.json`;
        const lindersStatePath = `terminal-checkpoint-state/v1/urgiis:linders/${lindersRunId}/a1b2c3d4-0001.json.gz`;

        const lindersPackedState = packCensusState({
          version: 1,
          tenants: [
            {
              code: "linders",
              scope: "linders-v1",
              acceptedAt: nowMs,
              entries: [{ id: "linders-day1" }],
            },
          ],
        });

        putText(lindersStatePath, lindersPackedState);

        const lindersV = Array.from({ length: 1_100 }, (_, i) =>
          makeVehicle("urgiis", "linders", "5HGCM100", i + 1),
        );

        putText(
          lindersPart,
          JSON.stringify(makeChunk("urgiis", lindersV, [makeYard("urgiis", "linders")])),
        );
        putText(
          lindersManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "urgiis:linders",
            source: "urgiis",
            day: today,
            runId: lindersRunId,
            parts: [lindersPart],
            cursor: { source: "urgiis", phase: "complete", statePath: lindersStatePath },
            checkpointStatePath: lindersStatePath,
          }),
        );

        const lindersRes = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "urgiis:linders",
            runId: lindersRunId,
            manifest: lindersManifest,
            day: today,
            attempt: 1,
          }),
          bucket: trackedBucket,
        });

        expect(lindersRes).toEqual({ kind: "published", accepted: 1_100 });

        // P1 #8: Verify checkpointStatePath with `:` was PRESERVED in terminal-cursor/v1/urgiis:linders.json!
        const savedCursorObj = objects.get("terminal-cursor/v1/urgiis:linders.json");
        expect(savedCursorObj).toBeDefined();

        const SavedCursorSchema = Schema.fromJsonString(
          Schema.Struct({ checkpointStatePath: Schema.optionalKey(Schema.String) }),
        );

        const savedCursor = Schema.decodeUnknownSync(SavedCursorSchema)(
          savedCursorObj ? new TextDecoder().decode(savedCursorObj.bytes) : "{}",
        );

        expect(savedCursor.checkpointStatePath).toBe(lindersStatePath);

        // Day 2 loadAutonomousStartContext reloads BOTH previousCheckpointStatePath and previousCheckpointState!
        const day2Ctx = yield* loadAutonomousStartContext({
          runnerKey: "urgiis:linders",
          day: today,
          runId: `auto-urgiis_linders-${today}-day2`,
          nowMs: nowMs + 86_400_000,
          bucket: trackedBucket,
          incrementalSources: new Set<IngestionSource>(["urgiis"]),
          recordingSources: new Set<IngestionSource>(),
          loadSourceContext: () => Effect.succeed(undefined),
        });

        expect(day2Ctx.previousCheckpointStatePath).toBe(lindersStatePath);
        expect(day2Ctx.previousCheckpointState).toBe(lindersPackedState);

        // --- P2 #2: Scoped manifest validation rejects tampered runnerKey, wrong day, traversal/cross-runner part, cross-run cursorKey, and cross-runner checkpointStatePath ---
        interface BadManifestPayload {
          readonly version: 1;
          readonly runnerKey: string;
          readonly source: IngestionSource;
          readonly day: typeof IngestionDay.Type;
          readonly runId: string;
          readonly parts: readonly string[];
          readonly cursorKey?: string;
          readonly checkpointStatePath?: string;
        }

        const badCases: Array<{
          readonly manifestKey: string;
          readonly payload: BadManifestPayload;
        }> = [
          {
            manifestKey: `progress/v2/${today}/aero/complete-auto-aero-bad1.json`,
            payload: {
              version: 1,
              runnerKey: "byot", // mismatched runnerKey!
              source: "aero",
              day: today,
              runId: "auto-aero-bad1",
              parts: [`progress/v2/${today}/aero/parts/auto-aero-bad1-p0.json`],
            },
          },
          {
            manifestKey: `progress/v2/${today}/aero/complete-auto-aero-bad2.json`,
            payload: {
              version: 1,
              runnerKey: "aero",
              source: "aero",
              day: yesterday, // mismatched permit.day!
              runId: "auto-aero-bad2",
              parts: [`progress/v2/${yesterday}/aero/parts/auto-aero-bad2-p0.json`],
            },
          },
          {
            manifestKey: `progress/v2/${today}/aero/complete-auto-aero-bad3.json`,
            payload: {
              version: 1,
              runnerKey: "aero",
              source: "aero",
              day: today,
              runId: "auto-aero-bad3",
              parts: [`progress/v2/${today}/byot/parts/stolen-p0.json`], // cross-runner part!
            },
          },
          {
            manifestKey: `progress/v2/${today}/aero/complete-auto-aero-bad4.json`,
            payload: {
              version: 1,
              runnerKey: "aero",
              source: "aero",
              day: today,
              runId: "auto-aero-bad4",
              parts: [`progress/v2/${today}/aero/parts/auto-aero-bad4-p0.json`],
              cursorKey: `progress/v2/${today}/aero/parts/other-run-cursor.json`, // cross-run cursorKey!
            },
          },
          {
            manifestKey: `progress/v2/${today}/aero/complete-auto-aero-bad5.json`,
            payload: {
              version: 1,
              runnerKey: "aero",
              source: "aero",
              day: today,
              runId: "auto-aero-bad5",
              parts: [`progress/v2/${today}/aero/parts/auto-aero-bad5-p0.json`],
              checkpointStatePath: `terminal-checkpoint-state/v1/byot/other/state.json.gz`, // cross-runner state!
            },
          },
        ];

        for (const c of badCases) {
          putText(c.manifestKey, JSON.stringify(c.payload));

          const res = yield* publishAutonomousManifest({
            permit: makeTestPermit({
              runnerKey: "aero",
              runId: c.payload.runId,
              manifest: c.manifestKey,
              day: today,
              attempt: 1,
            }),
            bucket: trackedBucket,
          });

          expect(res.kind).toBe("rejected");
        }
      }).pipe(Effect.provide(clientLayer)),
    );
  }, 60_000);

  test("P1 #5 + P1 #6 + P1 #7 + P2 #1 + P2 #4 + P2 #5: paused sources never crawl, disabled source stops cooldown + legacy respects activeToday, Better Stack reports on Day 2, GET /status strips leaseToken, and missing INGESTION_WORKER_URL fails closed", async () => {
    // 1. P1 #6: triggerDueAutonomousRunners skips paused sources and fails closed on readPausedSources error.
    const triggered: AutonomousRunnerKey[] = [];

    const pausedRes = await Effect.runPromise(
      triggerDueAutonomousRunners(
        ["aero", "byot"],
        DAY,
        () => Effect.succeed([]),
        (keys) =>
          Effect.sync(() => {
            triggered.push(...keys);
          }),
        () => Effect.succeed(new Set(["aero"])),
      ),
    );

    expect(pausedRes).toEqual({ skipped: false, due: 1 });
    expect(triggered).toEqual(["byot"]);

    const failClosedPauseRes = await Effect.runPromise(
      triggerDueAutonomousRunners(
        ["aero"],
        DAY,
        () => Effect.succeed([]),
        () => Effect.void,
        () => Effect.fail(new Error("db down")),
      ),
    );

    expect(failClosedPauseRes).toEqual({ skipped: true, due: 0 });

    // 2. P1 #5 + P1 #6 + P1 #7 + P2 #1: DO runtime enforces pause, disabled cleanup, 2-day Better Stack dedupe, and GET /status redaction.
    const DAY2 = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");
    const { storage } = createMemoryDoStorage();
    let nowMs = T0;
    let enabled: readonly AutonomousRunnerKey[] = ["aero", "byot"];
    let paused: ReadonlySet<string> = new Set(["byot"]);
    const startedRuns: string[] = [];
    const bsReports: Array<readonly [IngestionSource, ProviderReportState]> = [];
    let seq = 0;

    const rt = createAutonomousDoRuntime({
      storage,
      now: () => Effect.succeed(nowMs),
      utcDay: (ms) => (ms >= Date.parse("2026-12-28T00:00:00Z") ? DAY2 : DAY),
      enabledRunners: () => enabled,
      readPausedSources: () => Effect.succeed(paused),
      listLegacyDays: () => Effect.succeed([]),
      queryCommittedRunIds: () => Effect.succeed(new Set()),
      leaseFactory: (k, d) => {
        seq += 1;

        return {
          runnerKey: k,
          day: d,
          runId: `auto-${k}-${d}-${seq}`,
          leaseToken: `super-secret-lease-token-${seq}`,
        };
      },
      dispatchEffect: (eff) =>
        Effect.sync(() => {
          if (eff.tag === "StartContainer") startedRuns.push(eff.lease.runId);
        }),
      reportProvider: (src, st) =>
        Effect.sync(() => {
          bsReports.push([src, st]);
        }),
    });

    // Paused `byot` is never launched; active `aero` launches on DAY1.
    const t1 = await Effect.runPromise(rt.trigger(["aero", "byot"], DAY));
    expect(t1.started).toEqual(["aero"]);
    expect(startedRuns).toHaveLength(1);

    // P2 #1: buildIngestionStatusPayload strips leaseToken from running autonomous runner!
    const rawSnap = await Effect.runPromise(rt.status());

    const statusPayload = buildIngestionStatusPayload({
      day: DAY,
      enabled: ["aero"],
      paused: new Set(),
      days: [],
      nowMs,
      lastPublishedAt: new Map(),
      resumableSources: new Set(),
      operatorPasses: null,
      autonomous: rawSnap,
    });

    expect(JSON.stringify(statusPayload)).not.toContain("super-secret-lease-token-1");

    // Complete + publish aero on DAY1 -> Better Stack reports ("aero", "published").
    const rDay1 = rawSnap.runners.find(([k]) => k === "aero")?.[1];

    if (rDay1?.tag !== "RUNNING") throw new Error("expected aero RUNNING on DAY1");

    await Effect.runPromise(
      rt.callback(rDay1.lease, {
        kind: "complete",
        manifest: `progress/v2/${DAY}/aero/complete-${rDay1.lease.runId}.json`,
      }),
    );
    await Effect.runPromise(rt.alarm());
    const pub1 = (await Effect.runPromise(rt.status())).activePublish;

    if (!pub1) throw new Error("expected activePublish on DAY1");

    await Effect.runPromise(
      rt.publishResult(makeTestPermit(pub1), { kind: "published", accepted: 10 }),
    );
    expect(bsReports).toEqual([["aero", "published"]]);

    // Cross UTC midnight to DAY2: trigger + publish aero again -> Better Stack MUST report a SECOND time!
    nowMs = Date.parse("2026-12-28T05:00:00Z");
    const t2 = await Effect.runPromise(rt.trigger(["aero"], DAY2));
    expect(t2.started).toEqual(["aero"]);
    const rDay2 = (await Effect.runPromise(rt.status())).runners.find(([k]) => k === "aero")?.[1];

    if (rDay2?.tag !== "RUNNING") throw new Error("expected aero RUNNING on DAY2");

    await Effect.runPromise(
      rt.callback(rDay2.lease, {
        kind: "complete",
        manifest: `progress/v2/${DAY2}/aero/complete-${rDay2.lease.runId}.json`,
      }),
    );
    await Effect.runPromise(rt.alarm());
    const pub2 = (await Effect.runPromise(rt.status())).activePublish;

    if (!pub2) throw new Error("expected activePublish on DAY2");

    await Effect.runPromise(
      rt.publishResult(makeTestPermit(pub2), { kind: "published", accepted: 12 }),
    );
    expect(bsReports).toEqual([
      ["aero", "published"],
      ["aero", "published"],
    ]);

    // Unpause byot, start it, put it in cooldown, then remove byot from enabledRunners -> alarm MUST NOT relaunch!
    paused = new Set();
    await Effect.runPromise(rt.trigger(["byot"], DAY2));
    const byotRun = (await Effect.runPromise(rt.status())).runners.find(([k]) => k === "byot")?.[1];

    if (byotRun?.tag !== "RUNNING") throw new Error("expected byot RUNNING");

    await Effect.runPromise(
      rt.callback(byotRun.lease, { kind: "cooldown", mode: "refusal", retryMs: 60_000, cp: "cp1" }),
    );
    const startsBeforeDisable = startedRuns.length;
    enabled = ["aero"]; // remove byot from AUTONOMOUS_CONTAINER_SOURCES
    nowMs += 120_000;
    await Effect.runPromise(rt.alarm());
    expect(startedRuns.length).toBe(startsBeforeDisable);
    expect((await Effect.runPromise(rt.status())).runners.find(([k]) => k === "byot")?.[1]).toEqual(
      { tag: "IDLE" },
    );

    // 3. P1 #5: runDuePass passes real activeToday so legacy does NOT run a source still active in AutonomousCoordinatorDO.
    const clientLayer = PgliteClient.layer();

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const legacySourcesStarted: IngestionSource[] = [];
        const saves: (SaveSourceCensus | undefined)[] = [];

        const passRes = yield* runDuePass(
          { day: DAY, maxSources: 5 },
          dbLayer,
          () => Effect.succeed({ status: 200, text: "{}", runnerLabel: "HTTP worker" as const }),
          () => Effect.succeed({ status: 200, text: "{}" }),
          () => Effect.void,
          () => Effect.void,
          () => Effect.void,
          () => Effect.succeed(true),
          () => Effect.succeed({ status: "missing" as const }),
          () => ({
            load: () => Effect.succeed({ status: "missing" as const }),
            save: () => Effect.succeed(true),
            clear: () => Effect.void,
          }),
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            save: () => Effect.void,
            delete: () => Effect.void,
          },
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            merge: () => Effect.void,
            reserve: () => Effect.void,
          },
          { load: () => Effect.succeed([]), merge: () => Effect.void },
          { load: () => Effect.succeed({ status: "missing" as const }), merge: () => Effect.void },
          { load: () => Effect.succeed({}), save: () => Effect.void },
          () => Effect.succeed({}),
          () => Effect.void,
          () => Effect.succeed(false),
          {
            readAutonomousActiveToday: () => Effect.succeed(["aero"]),
            saveCensus: publishSourceCensus,
            runSource: (p) => {
              legacySourcesStarted.push(p.source);
              saves.push(p.saveCensus);

              return Effect.succeed({
                source: p.source,
                day: p.day,
                runId: p.runId,
                status: "already_published" as const,
              });
            },
          },
        ).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                INGESTION_CONTAINER_SECRET: "sec",
                INGESTION_ENABLED_SOURCES: "aero,byot",
                AUTONOMOUS_CONTAINER_SOURCES: "", // aero removed from env, still activeToday!
              }),
            ),
          ),
        );

        expect(passRes.status).toBe("ok");
        expect(legacySourcesStarted).toEqual(["byot"]);
        expect(saves).toEqual([publishSourceCensus]);

        // 4. P2 #4 + P2 #5: createAutonomousCoordinatorDo fails closed when INGESTION_WORKER_URL is missing
        //    (never falls back to production URL!) and blocks trigger when legacy already owns the source on day.
        const startCalls: string[] = [];
        const { storage: s2 } = createMemoryDoStorage();
        const { bucket: b2 } = createCombinedMemoryBucket();

        const missingUrlConfig = ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            INGESTION_CONTAINER_SECRET: "sec",
            AUTONOMOUS_CONTAINER_SOURCES: "aero,joliet",
            // INGESTION_WORKER_URL intentionally omitted!
          }),
        );

        const doNoUrl = yield* createAutonomousCoordinatorDo(
          {
            storage: s2,
            bucket: b2,
            database: dbLayer,
            autoSlotFor: () => ({
              startRun: (body) =>
                Effect.sync(() => {
                  startCalls.push(body);

                  return { status: 202, text: "ok" };
                }),
              checkpointAndStop: () => Effect.succeed({ status: 200, text: "ok" }),
              destroy: () => Effect.void,
            }),
            publishHooks: emptyAutonomousStores,
            now: () => Effect.succeed(T0),
          },
          missingUrlConfig,
        );

        yield* doNoUrl.trigger(["aero"], DAY);
        // MUST NOT fall back to production worker URL!
        expect(startCalls).toEqual([]);

        // Legacy owns `joliet` on DAY -> DO trigger MUST reject `joliet` (canStartAutonomousRunner guard!).
        yield* sql`INSERT INTO inventory.ingestion_source_day(source, day, attempts, published, validation_rejected, last_started_at, last_run_id)
          VALUES('joliet', ${DAY}::date, 1, false, false, ${T0}, ${`cf-joliet-${DAY}-legacy`})`;

        const blockedByLegacy = yield* doNoUrl.trigger(["joliet"], DAY);
        expect(blockedByLegacy.started).toEqual([]);
      }).pipe(Effect.provide(clientLayer)),
    );
  }, 60_000);

  test("Opus R2 P1s + P2s PGlite E2E: mid-staging retry after plan opens, 20k+ autonomous publish, multi-URG midnight + later-day publish, and sibling validation_rejected reset", async () => {
    const clientLayer = PgliteClient.layer();
    const nowMs = Date.now();

    const today = Schema.decodeUnknownSync(IngestionDay)(
      new Date(nowMs).toISOString().slice(0, 10),
    );

    const yesterday = Schema.decodeUnknownSync(IngestionDay)(
      new Date(nowMs - 86_400_000).toISOString().slice(0, 10),
    );

    const baselineAt = nowMs - 2 * 86_400_000;

    const makeChunk = (
      source: IngestionSource,
      vehicles: CensusVehicle[],
      yards: CensusYard[],
    ): ChunkResponse => ({
      source,
      status: "paused",
      terminal: false,
      cursor: null,
      pagesProcessed: 1,
      raw: vehicles.length,
      processed: vehicles.length,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles,
      yards,
      observedVins: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
      errors: [],
    });

    const { bucket, putText } = createCombinedMemoryBucket();

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        // --- 1. R2-A P1 #1: Attempt 1 opens census plan and fails mid-staging with SQL error -> Attempt 2 retries cleanly and publishes! ---
        yield* seedSourceCensusBaseline({
          source: "aero",
          runId: "seed-aero-r2-p1-1",
          publishedAt: baselineAt,
          accepted: 50,
          sha256: "a".repeat(64),
          yards: [{ code: "aero-main", accepted: 50 }],
        });

        const aeroRunId = `auto-aero-${today}-midstage`;
        const aeroPart0 = `progress/v2/${today}/aero/parts/${aeroRunId}-p0.json`;
        const aeroPart1 = `progress/v2/${today}/aero/parts/${aeroRunId}-p1.json`;
        const aeroManifest = `progress/v2/${today}/aero/complete-${aeroRunId}.json`;

        const aeroV = Array.from({ length: 50 }, (_, i) =>
          makeVehicle("aero", "aero-main", "1HGCM200", i + 1),
        );

        putText(
          aeroPart0,
          JSON.stringify(makeChunk("aero", aeroV.slice(0, 25), [makeYard("aero", "aero-main")])),
        );
        putText(aeroPart1, JSON.stringify(makeChunk("aero", aeroV.slice(25), [])));
        putText(
          aeroManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "aero",
            source: "aero",
            day: today,
            runId: aeroRunId,
            parts: [aeroPart0, aeroPart1],
            cursor: { done: true },
          }),
        );

        // Inject a transient SQL failure when staging metadata part (ordinal 1) on attempt 1 AFTER plan opens & part 0 stages!
        yield* sql.unsafe(`
          CREATE OR REPLACE FUNCTION inventory.fail_stage_part_once() RETURNS trigger AS $$
          BEGIN
            IF NEW.run_id = '${aeroRunId}' AND NEW.ordinal = 1 THEN
              RAISE EXCEPTION 'simulated transient staging sql error' USING ERRCODE = '40001';
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql
        `);
        yield* sql.unsafe(`
          CREATE TRIGGER trg_fail_stage_part_once
            BEFORE INSERT ON inventory.source_census_part
            FOR EACH ROW EXECUTE FUNCTION inventory.fail_stage_part_once()
        `);

        const anchoredStart = nowMs - 2_000;

        const attempt1 = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "aero",
            runId: aeroRunId,
            manifest: aeroManifest,
            day: today,
            attempt: 1,
            planStartedAt: anchoredStart,
          }),
          bucket,
        });

        expect(attempt1.kind).toBe("held_failed");

        // Confirm census plan WAS opened and part 0 WAS staged on attempt 1!
        const openedPlans = yield* sql<{ run_id: string }>`
          SELECT run_id FROM inventory.source_census WHERE run_id = ${aeroRunId}
        `;

        const stagedPartsAfter1 = yield* sql<{ ordinal: number }>`
          SELECT ordinal::integer AS ordinal FROM inventory.source_census_part WHERE run_id = ${aeroRunId}
        `;

        expect(openedPlans).toHaveLength(1);
        expect(stagedPartsAfter1.map((r) => r.ordinal)).toEqual([0]);

        // Clear transient SQL fault -> attempt 2 retries cleanly and publishes (even if planStartedAt weren't passed, and with it passed)!
        yield* sql.unsafe(`DROP TRIGGER trg_fail_stage_part_once ON inventory.source_census_part`);
        yield* sql.unsafe(`DROP FUNCTION inventory.fail_stage_part_once()`);

        const attempt2 = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "aero",
            runId: aeroRunId,
            manifest: aeroManifest,
            day: today,
            attempt: 2,
            planStartedAt: anchoredStart,
          }),
          bucket,
        });

        expect(attempt2).toEqual({ kind: "published", accepted: 50 });

        // --- 2. R2-A P1 #2: 20,000+ car autonomous manifest publishes cleanly on attempt 1 (never deferred by stub progressStore)! ---
        const largeCount = 20_005;

        yield* seedSourceCensusBaseline({
          source: "row52",
          runId: "seed-row52-20k",
          publishedAt: baselineAt,
          accepted: largeCount,
          sha256: "b".repeat(64),
          yards: [{ code: "row52-1", accepted: largeCount }],
        });

        const r52RunId = `auto-row52-${today}-20k`;
        const r52Parts: string[] = [];
        const perPart = 4_001;

        for (let p = 0; p < 5; p += 1) {
          const partKey = `progress/v2/${today}/row52/parts/${r52RunId}-p${p}.json`;
          const start = p * perPart;

          const partVehicles = Array.from({ length: perPart }, (_, i) =>
            makeVehicle("row52", "row52-1", "2HGCM300", start + i + 1),
          );

          putText(
            partKey,
            JSON.stringify(
              makeChunk("row52", partVehicles, p === 0 ? [makeYard("row52", "row52-1")] : []),
            ),
          );
          r52Parts.push(partKey);
        }

        const r52Manifest = `progress/v2/${today}/row52/complete-${r52RunId}.json`;
        putText(
          r52Manifest,
          JSON.stringify({
            version: 1,
            runnerKey: "row52",
            source: "row52",
            day: today,
            runId: r52RunId,
            parts: r52Parts,
            cursor: null,
          }),
        );

        const largeRes = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "row52",
            runId: r52RunId,
            manifest: r52Manifest,
            day: today,
            attempt: 1,
          }),
          bucket,
        });

        expect(largeRes).toEqual({ kind: "published", accepted: largeCount });

        // --- 3. R2-A P1 #3 + R2-A P2 #4: Multiple URG tenants publish yesterday's crawl after UTC midnight cleanly,
        //        even after another tenant publishes today, AND sibling claim clears validation_rejected for retries! ---
        yield* seedSourceCensusBaseline({
          source: "urgiis",
          runId: "seed-urgiis-r2-mid",
          publishedAt: baselineAt,
          accepted: 1_800,
          sha256: "c".repeat(64),
          yards: [
            { code: "eagle-martinsburg", accepted: 500 },
            { code: "linders", accepted: 1_100 },
            { code: "fitz", accepted: 200 },
          ],
        });

        const publishUrgTenant = (opts: {
          readonly runnerKey: `urgiis:${"eagle" | "linders" | "fitz"}`;
          readonly yardCode: string;
          readonly day: typeof IngestionDay.Type;
          readonly runId: string;
          readonly vinPrefix: string;
          readonly count: number;
          readonly attempt?: number;
        }) =>
          Effect.gen(function* () {
            const p0 = `progress/v2/${opts.day}/${opts.runnerKey}/parts/${opts.runId}-p0.json`;
            const p1 = `progress/v2/${opts.day}/${opts.runnerKey}/parts/${opts.runId}-p1.json`;
            const mKey = `progress/v2/${opts.day}/${opts.runnerKey}/complete-${opts.runId}.json`;

            const vehicles = Array.from({ length: opts.count }, (_, i) =>
              makeVehicle("urgiis", opts.yardCode, opts.vinPrefix, i + 1),
            );

            const half = Math.floor(opts.count / 2);

            putText(
              p0,
              JSON.stringify(
                makeChunk("urgiis", vehicles.slice(0, half), [makeYard("urgiis", opts.yardCode)]),
              ),
            );
            putText(p1, JSON.stringify(makeChunk("urgiis", vehicles.slice(half), [])));
            putText(
              mKey,
              JSON.stringify({
                version: 1,
                runnerKey: opts.runnerKey,
                source: "urgiis",
                day: opts.day,
                runId: opts.runId,
                parts: [p0, p1],
                cursor: null,
              }),
            );

            return yield* publishAutonomousManifest({
              permit: makeTestPermit({
                runnerKey: opts.runnerKey,
                runId: opts.runId,
                manifest: mKey,
                day: opts.day,
                attempt: opts.attempt ?? 1,
              }),
              bucket,
            });
          });

        // 3a. urgiis:eagle publishes yesterday's 2-part crawl after UTC midnight!
        const eagleMid = yield* publishUrgTenant({
          runnerKey: "urgiis:eagle",
          yardCode: "eagle-martinsburg",
          day: yesterday,
          runId: `auto-urgiis_eagle-${yesterday}-mid`,
          vinPrefix: "3HGCM400",
          count: 500,
        });

        expect(eagleMid).toEqual({ kind: "published", accepted: 500 });

        // 3b. urgiis:linders publishes yesterday's 2-part crawl right after eagle (previously failed with not_due!).
        const lindersMid = yield* publishUrgTenant({
          runnerKey: "urgiis:linders",
          yardCode: "linders",
          day: yesterday,
          runId: `auto-urgiis_linders-${yesterday}-mid`,
          vinPrefix: "4HGCM400",
          count: 1_100,
        });

        expect(lindersMid).toEqual({ kind: "published", accepted: 1_100 });

        // 3c. urgiis:eagle now publishes TODAY's crawl (a later day in inventory.source_census)...
        const eagleToday = yield* publishUrgTenant({
          runnerKey: "urgiis:eagle",
          yardCode: "eagle-martinsburg",
          day: today,
          runId: `auto-urgiis_eagle-${today}-cur`,
          vinPrefix: "3HGCM400",
          count: 500,
        });

        expect(eagleToday).toEqual({ kind: "published", accepted: 500 });

        // 3d. ...and urgiis:fitz STILL publishes yesterday's crawl cleanly (publication/source.ts scoped to tenant yards!).
        const fitzMid = yield* publishUrgTenant({
          runnerKey: "urgiis:fitz",
          yardCode: "fitz",
          day: yesterday,
          runId: `auto-urgiis_fitz-${yesterday}-mid`,
          vinPrefix: "5HGCM400",
          count: 200,
        });

        expect(fitzMid).toEqual({ kind: "published", accepted: 200 });

        // 3e. R2-A P2 #4: Simulate eagle rejected on today (validation_rejected = true, published = false),
        //     then linders claims today -> validation_rejected MUST clear to false so linders can retry on attempt 2!
        yield* sql`
          UPDATE inventory.ingestion_source_day
          SET published = false, validation_rejected = true, last_completed_at = ${nowMs - 5_000},
              last_run_id = ${`auto-urgiis_eagle-${today}-rej`}
          WHERE source = 'urgiis' AND day = ${today}::date
        `;

        const lindersRetryRunId = `auto-urgiis_linders-${today}-retry`;

        const freshSiblingClaim = yield* recordAttemptStart({
          source: "urgiis",
          day: today,
          runId: lindersRetryRunId,
          startedAt: nowMs - 1_000,
          allowRepublish: true,
          autonomousClaim: { kind: "tenant", isRetry: false },
        });

        expect(freshSiblingClaim).not.toBeNull();

        const dayRowAfterSiblingClaim = yield* sql<{ validation_rejected: boolean }>`
          SELECT validation_rejected FROM inventory.ingestion_source_day
          WHERE source = 'urgiis' AND day = ${today}::date
        `;

        expect(dayRowAfterSiblingClaim[0]?.validation_rejected).toBe(false);

        // Simulate linders attempt 1 crashing before recordAttemptStop -> attempt 2 retry succeeds!
        const lindersRetryOk = yield* publishUrgTenant({
          runnerKey: "urgiis:linders",
          yardCode: "linders",
          day: today,
          runId: lindersRetryRunId,
          vinPrefix: "4HGCM400",
          count: 1_100,
          attempt: 2,
        });

        expect(lindersRetryOk).toEqual({ kind: "published", accepted: 1_100 });
      }).pipe(Effect.provide(clientLayer)),
    );
  }, 120_000);

  test("Opus R2 P2s DO runtime: pause read failure preserves checkpoint/counters, callback refreshes paused sources across DO restart, and Better Stack reports persist across DO restart", async () => {
    const DAY3 = Schema.decodeUnknownSync(IngestionDay)("2026-12-29");
    const { storage } = createMemoryDoStorage();
    let nowMs = T0;
    let paused: ReadonlySet<string> = new Set();
    let failPauseRead = false;

    const startedContainers: Array<{
      readonly runnerKey: AutonomousRunnerKey;
      readonly cp: string | null;
    }> = [];

    const bsReports: Array<readonly [IngestionSource, ProviderReportState]> = [];
    let seq = 0;

    const makeRuntime = () =>
      createAutonomousDoRuntime({
        storage,
        now: () => Effect.succeed(nowMs),
        utcDay: (ms) => (ms >= Date.parse("2026-12-29T00:00:00Z") ? DAY3 : DAY),
        enabledRunners: () => ["aero", "joliet", "littleton"],
        readPausedSources: () =>
          failPauseRead ? Effect.fail(new Error("transient db blip")) : Effect.succeed(paused),
        listLegacyDays: () => Effect.succeed([]),
        queryCommittedRunIds: () => Effect.succeed(new Set()),
        leaseFactory: (k, d) => {
          seq += 1;

          return {
            runnerKey: k,
            day: d,
            runId: `auto-${k}-${d}-${seq}`,
            leaseToken: `tok-${seq}`,
          };
        },
        dispatchEffect: (eff) =>
          Effect.sync(() => {
            if (eff.tag === "StartContainer") {
              startedContainers.push({ runnerKey: eff.lease.runnerKey, cp: eff.cp });
            }
          }),
        reportProvider: (src, st) =>
          Effect.sync(() => {
            bsReports.push([src, st]);
          }),
      });

    // 1. R2-A P2 #5: Transient readPausedSources failure skips launch WITHOUT resetting runner to IDLE (checkpoint & counters preserved!).
    let rt = makeRuntime();
    await Effect.runPromise(rt.trigger(["aero"], DAY));
    const aeroRun = (await Effect.runPromise(rt.status())).runners.find(([k]) => k === "aero")?.[1];

    if (aeroRun?.tag !== "RUNNING") throw new Error("expected aero RUNNING");

    await Effect.runPromise(
      rt.callback(aeroRun.lease, {
        kind: "cooldown",
        mode: "refusal",
        retryMs: 60_000,
        cp: "progress/v2/2026-12-27/aero/checkpoint.json#4",
      }),
    );

    const startsBeforeOutage = startedContainers.length;
    failPauseRead = true;
    nowMs += 120_000;
    await Effect.runPromise(rt.alarm());
    // Must NOT launch AND must NOT wipe runner to IDLE!
    expect(startedContainers.length).toBe(startsBeforeOutage);

    const aeroDuringOutage = (await Effect.runPromise(rt.status())).runners.find(
      ([k]) => k === "aero",
    )?.[1];

    expect(aeroDuringOutage?.tag).toBe("COOLDOWN");

    if (aeroDuringOutage?.tag === "COOLDOWN") {
      expect(aeroDuringOutage.meta.cp).toBe("progress/v2/2026-12-27/aero/checkpoint.json#4");
      expect(aeroDuringOutage.meta.cooldowns).toBe(1);
    }

    // Alarm must back off (not hot-loop at nowMs)!
    expect(await Effect.runPromise(storage.getAlarm())).toBeGreaterThan(nowMs);

    // Once readPausedSources recovers, alarm launches aero WITH its preserved checkpoint!
    failPauseRead = false;
    nowMs += 60_000;
    await Effect.runPromise(rt.alarm());
    expect(startedContainers.at(-1)).toEqual({
      runnerKey: "aero",
      cp: "progress/v2/2026-12-27/aero/checkpoint.json#4",
    });

    // 2. R2-A P2 #6: DO restart + callback launching queued sibling refreshes paused sources so paused sibling NEVER launches!
    //    joliet and littleton share the `vinplus` group (limit = 1).
    await Effect.runPromise(rt.trigger(["joliet", "littleton"], DAY));
    const snapQueued = await Effect.runPromise(rt.status());
    const jolietRun = snapQueued.runners.find(([k]) => k === "joliet")?.[1];
    const littletonQueued = snapQueued.runners.find(([k]) => k === "littleton")?.[1];

    if (jolietRun?.tag !== "RUNNING") throw new Error("expected joliet RUNNING");
    expect(littletonQueued?.tag).toBe("QUEUED_GROUP");

    // Simulate DO restart + operator pauses `littleton` in Postgres before joliet sends complete callback!
    paused = new Set(["littleton"]);
    rt = makeRuntime();
    const startsBeforeCb = startedContainers.length;
    await Effect.runPromise(
      rt.callback(jolietRun.lease, {
        kind: "complete",
        manifest: `progress/v2/${DAY}/joliet/complete-${jolietRun.lease.runId}.json`,
      }),
    );
    await Effect.runPromise(rt.alarm());
    // `littleton` MUST NOT have been launched!
    expect(startedContainers.slice(startsBeforeCb).some((s) => s.runnerKey === "littleton")).toBe(
      false,
    );
    expect(
      (await Effect.runPromise(rt.status())).runners.find(([k]) => k === "littleton")?.[1],
    ).toEqual({ tag: "IDLE" });

    // 3. R2-A P2 #8: Better Stack reported keys persist in DO storage so DO restart 40h later never re-sends false "published"!
    const jolietPub = (await Effect.runPromise(rt.status())).activePublish;

    if (!jolietPub) throw new Error("expected joliet activePublish");

    await Effect.runPromise(
      rt.publishResult(makeTestPermit(jolietPub), { kind: "published", accepted: 500 }),
    );
    expect(bsReports).toEqual([["joliet", "published"]]);

    // Simulate DO restart 40 hours later on DAY3!
    nowMs = Date.parse("2026-12-29T16:00:00Z");
    rt = makeRuntime();
    await Effect.runPromise(rt.alarm());
    await Effect.runPromise(rt.status());
    // MUST NOT re-send a duplicate ("joliet", "published") heartbeat!
    expect(bsReports).toEqual([["joliet", "published"]]);
  });

  test("Opus R3 P2s PGlite E2E: URG checkpointStatePath retained on held stop (legacy still deletes), same-run retry reopens plan after live car count change while preserving closure integrity, and paused_source publish stays resumable", async () => {
    const clientLayer = PgliteClient.layer();
    const nowMs = Date.now();

    const today = Schema.decodeUnknownSync(IngestionDay)(
      new Date(nowMs).toISOString().slice(0, 10),
    );

    const yesterday = Schema.decodeUnknownSync(IngestionDay)(
      new Date(nowMs - 86_400_000).toISOString().slice(0, 10),
    );

    const yesterdayStart = Date.parse(`${yesterday}T00:00:00.000Z`);

    const store = new Map<string, string>();
    const deletedKeys: string[] = [];

    const putText = (k: string, v: string) => {
      store.set(k, v);
    };

    const bucket: StreamingAutonomousBucket = {
      put: (k, s) =>
        Stream.runCollect(s).pipe(
          Effect.map((chunks) => {
            store.set(k, new TextDecoder().decode(Buffer.concat([...chunks])));
          }),
        ),
      get: (k) =>
        Effect.sync(() => {
          const text = store.get(k);

          return text === undefined
            ? null
            : {
                body: Stream.make(new TextEncoder().encode(text)),
                text: () => Effect.succeed(text),
                httpMetadata: { contentType: "application/json" },
              };
        }),
      delete: (k) =>
        Effect.sync(() => {
          deletedKeys.push(k);
          store.delete(k);
        }),
    };

    const makeVehicle = (
      source: "urgiis" | "aero",
      vin: string,
      locationCode: string,
      dayStr: string,
    ) => ({
      source,
      vin,
      year: 2018,
      make: "Honda",
      model: "Civic",
      color: "Gray",
      stockNumber: vin.slice(-6),
      imageUrl: null,
      availableDate: `${dayStr}T00:00:00.000Z`,
      locationCode,
      locationName: locationCode,
      locationCity: "Martinsburg",
      state: "West Virginia",
      stateAbbr: "WV",
      lat: 39.4562,
      lng: -77.9639,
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

    const makeYard = (source: "urgiis" | "aero", code: string) => ({
      source,
      code,
      name: code,
      operator: null,
      address: null,
      city: "Martinsburg",
      state: "West Virginia",
      postalCode: null,
      lat: 39.4562,
      lng: -77.9639,
      websiteUrl: null,
      phone: null,
      email: null,
    });

    const makeUrgVehicles = (prefix: string, locationCode: string, count: number, dayStr: string) =>
      Array.from({ length: count }, (_, i) =>
        makeVehicle("urgiis", `${prefix}${String(i).padStart(9, "0")}`, locationCode, dayStr),
      );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupSchema;

        yield* seedSourceCensusBaseline({
          source: "urgiis",
          runId: "seed-urgiis-r3",
          publishedAt: yesterdayStart - 86_400_000,
          accepted: 500,
          sha256: "e".repeat(64),
          yards: [{ code: "eagle-martinsburg", accepted: 500 }],
        });

        yield* seedSourceCensusBaseline({
          source: "aero",
          runId: "seed-aero-r3",
          publishedAt: yesterdayStart - 86_400_000,
          accepted: 50,
          sha256: "a".repeat(64),
          yards: [{ code: "aero-main", accepted: 50 }],
        });

        // Publish yesterday's 500-vehicle urgiis:eagle census so inventory.vehicle + search facets
        // hold 500 live vehicles in eagle-martinsburg (scopedSourcePrior === 500).
        const initialVehicles = makeUrgVehicles("1HGCM500", "eagle-martinsburg", 500, yesterday);
        const yRunId = `auto-urgiis_eagle-${yesterday}-seed`;
        const yPart0 = `progress/v2/${yesterday}/urgiis:eagle/parts/${yRunId}-p0.json`;
        const yManifest = `progress/v2/${yesterday}/urgiis:eagle/complete-${yRunId}.json`;

        putText(
          yPart0,
          JSON.stringify({
            source: "urgiis",
            status: "paused",
            terminal: false,
            cursor: null,
            pagesProcessed: 1,
            raw: 500,
            processed: 500,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: initialVehicles,
            yards: [makeYard("urgiis", "eagle-martinsburg")],
            observedVins: initialVehicles.map((v) => ({
              vin: v.vin,
              locationCode: "eagle-martinsburg",
            })),
            errors: [],
          }),
        );
        putText(
          yManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "urgiis:eagle",
            source: "urgiis",
            day: yesterday,
            runId: yRunId,
            parts: [yPart0],
            cursor: { done: true },
          }),
        );

        const seedPub = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "urgiis:eagle",
            runId: yRunId,
            manifest: yManifest,
            day: yesterday,
            attempt: 1,
            planStartedAt: yesterdayStart + 3_600_000,
          }),
          bucket,
        });

        expect(seedPub).toEqual({ kind: "published", accepted: 500 });

        // Ensure today's planStartedAt is strictly after yesterday's seed commit timestamp.
        yield* Effect.sleep(10);
        const anchoredStart = Date.now();

        // --- 1. R3-A P2 #1: Keep URG manifest checkpointStatePath on held stop (autonomousClaim set) ---
        const todayVehicles = makeUrgVehicles("1HGCM500", "eagle-martinsburg", 500, today);
        const eagleRunId = `auto-urgiis_eagle-${today}-r3-1`;
        const eagleStatePath = `terminal-checkpoint-state/v1/urgiis:eagle/${eagleRunId}/final.json.gz`;
        const eaglePart0 = `progress/v2/${today}/urgiis:eagle/parts/${eagleRunId}-p0.json`;
        const eaglePart1 = `progress/v2/${today}/urgiis:eagle/parts/${eagleRunId}-p1.json`;
        const eagleManifest = `progress/v2/${today}/urgiis:eagle/complete-${eagleRunId}.json`;

        putText(eagleStatePath, "gzip:eagle-terminal-state");
        putText(
          eaglePart0,
          JSON.stringify({
            source: "urgiis",
            status: "paused",
            terminal: false,
            cursor: null,
            pagesProcessed: 1,
            raw: 250,
            processed: 250,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: todayVehicles.slice(0, 250),
            yards: [makeYard("urgiis", "eagle-martinsburg")],
            observedVins: todayVehicles
              .slice(0, 250)
              .map((v) => ({ vin: v.vin, locationCode: "eagle-martinsburg" })),
            errors: [],
          }),
        );
        putText(
          eaglePart1,
          JSON.stringify({
            source: "urgiis",
            status: "paused",
            terminal: false,
            cursor: null,
            pagesProcessed: 1,
            raw: 250,
            processed: 250,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: todayVehicles.slice(250, 500),
            yards: [],
            observedVins: todayVehicles
              .slice(250, 500)
              .map((v) => ({ vin: v.vin, locationCode: "eagle-martinsburg" })),
            errors: [],
          }),
        );
        putText(
          eagleManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "urgiis:eagle",
            source: "urgiis",
            day: today,
            runId: eagleRunId,
            parts: [eaglePart0, eaglePart1],
            cursor: { done: true, statePath: eagleStatePath },
            checkpointStatePath: eagleStatePath,
          }),
        );

        const deletedCheckpointStates: string[] = [];

        const checkpointStateStore = {
          load: (path: string) =>
            Effect.succeed(
              store.has(path)
                ? { status: "found" as const, packed: store.get(path) ?? "" }
                : { status: "missing" as const },
            ),
          save: (path: string, packed: string) =>
            Effect.sync(() => {
              store.set(path, packed);
            }),
          delete: (paths: readonly string[]) =>
            Effect.sync(() => {
              for (const p of paths) {
                deletedCheckpointStates.push(p);
                store.delete(p);
              }
            }),
        };

        // Trigger a transient SQL error during guardInputs (census-driver.ts held stop without preserveCheckpoint).
        yield* sql`ALTER TABLE inventory.source_census_published_yard RENAME TO source_census_published_yard_tmp`;

        const heldGuard = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "urgiis:eagle",
            runId: eagleRunId,
            manifest: eagleManifest,
            day: today,
            attempt: 1,
            planStartedAt: anchoredStart,
          }),
          bucket,
          checkpointStateStore,
        });

        yield* sql`ALTER TABLE inventory.source_census_published_yard_tmp RENAME TO source_census_published_yard`;

        expect(heldGuard.kind).toBe("held_failed");
        // Manifest's terminal checkpoint state MUST NOT have been deleted on held stop!
        expect(deletedCheckpointStates).not.toContain(eagleStatePath);
        expect(store.get(eagleStatePath)).toBe("gzip:eagle-terminal-state");

        // 1b. Legacy held stop (autonomousClaim absent) STILL deletes ephemeral checkpointStatePath!
        const legacyStatePath = `checkpoint-state/v1/${today}/urgiis/legacy-held-state.json.gz`;
        putText(legacyStatePath, "gzip:legacy-state");
        yield* sql`DELETE FROM inventory.ingestion_source_day WHERE source = 'urgiis' AND day = ${today}::date`;
        yield* sql`ALTER TABLE inventory.source_census_published_yard RENAME TO source_census_published_yard_tmp`;

        const legacyHeld = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: `cf-urgiis-${today}-legacy-held`,
          runner: {
            runChunk: () =>
              Effect.succeed({
                source: "urgiis" as const,
                status: "complete" as const,
                terminal: true,
                cursor: { done: true },
                checkpointStatePath: legacyStatePath,
                pagesProcessed: 1,
                raw: 500,
                processed: 500,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: todayVehicles,
                yards: [makeYard("urgiis", "eagle-martinsburg")],
                observedVins: todayVehicles.map((v) => ({
                  vin: v.vin,
                  locationCode: "eagle-martinsburg",
                })),
                errors: [],
              }),
          },
          maxChunks: 2,
          progressStore: {
            load: () => Effect.succeed({ status: "missing" }),
            save: () => Effect.succeed(true),
            clear: () => Effect.void,
          },
          checkpointStateStore,
        });

        yield* sql`ALTER TABLE inventory.source_census_published_yard_tmp RENAME TO source_census_published_yard`;

        expect(legacyHeld.status).toBe("held");
        expect(deletedCheckpointStates).toContain(legacyStatePath);
        expect(store.has(legacyStatePath)).toBe(false);

        // Reset day row so autonomous retry test starts cleanly.
        yield* sql`DELETE FROM inventory.ingestion_source_day WHERE source = 'urgiis' AND day = ${today}::date`;

        // --- 2. R3-A P2 #2: Same-run retry reopens plan when live car count changes between attempts ---
        // Attempt 1 opens the census plan with priorAccepted = 500, stages parts, and fails transiently
        // before commit via a temporary constraint on search.yard_point.
        yield* sql`ALTER TABLE search.yard_point ADD CONSTRAINT r3_fail_commit CHECK (source <> 'urgiis') NOT VALID`;

        const failBeforeCommit = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "urgiis:eagle",
            runId: eagleRunId,
            manifest: eagleManifest,
            day: today,
            attempt: 1,
            planStartedAt: anchoredStart,
          }),
          bucket,
          checkpointStateStore,
        });

        yield* sql`ALTER TABLE search.yard_point DROP CONSTRAINT r3_fail_commit`;

        expect(failBeforeCommit.kind).toBe("held_failed");

        // Verify the plan was opened with priorAccepted = 500 and is still uncommitted (receipt IS NULL).
        const openedBefore = yield* sql<{ plan: { priorAccepted: number }; receipt: unknown }>`
          SELECT plan, receipt FROM inventory.source_census
          WHERE source = 'urgiis' AND day = ${today}::date AND run_id = ${eagleRunId}
        `;

        expect(openedBefore).toHaveLength(1);
        expect(openedBefore[0]?.plan.priorAccepted).toBe(500);
        expect(openedBefore[0]?.receipt).toBeNull();

        // Simulate another source (`aero`) publishing and claiming 2 of eagle's VINs between
        // publish attempt 1 and attempt 2 -> live car count for eagle-martinsburg drops from 500 to 498!
        const aeroVehicles = [
          makeVehicle("aero", initialVehicles[0]?.vin ?? "1HGCM500000000000", "aero-main", today),
          makeVehicle("aero", initialVehicles[1]?.vin ?? "1HGCM500000000001", "aero-main", today),
          ...Array.from({ length: 48 }, (_, i) =>
            makeVehicle("aero", `2HGCM500${String(i).padStart(9, "0")}`, "aero-main", today),
          ),
        ];

        const aeroRunId = `auto-aero-${today}-claim-vins`;
        const aeroPart0 = `progress/v2/${today}/aero/parts/${aeroRunId}-p0.json`;
        const aeroManifest = `progress/v2/${today}/aero/complete-${aeroRunId}.json`;

        putText(
          aeroPart0,
          JSON.stringify({
            source: "aero",
            status: "paused",
            terminal: false,
            cursor: null,
            pagesProcessed: 1,
            raw: aeroVehicles.length,
            processed: aeroVehicles.length,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: aeroVehicles,
            yards: [makeYard("aero", "aero-main")],
            observedVins: aeroVehicles.map((v) => ({ vin: v.vin, locationCode: "aero-main" })),
            errors: [],
          }),
        );
        putText(
          aeroManifest,
          JSON.stringify({
            version: 1,
            runnerKey: "aero",
            source: "aero",
            day: today,
            runId: aeroRunId,
            parts: [aeroPart0],
            cursor: { done: true },
          }),
        );

        const aeroPub = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "aero",
            runId: aeroRunId,
            manifest: aeroManifest,
            day: today,
            attempt: 1,
            planStartedAt: anchoredStart,
          }),
          bucket,
        });

        expect(aeroPub).toEqual({ kind: "published", accepted: 50 });

        // Verify openSourceCensus invariants before retrying:
        const [rawPlanRow] = yield* sql<{ plan: Parameters<typeof openSourceCensus>[0] }>`
          SELECT plan FROM inventory.source_census
          WHERE source = 'urgiis' AND day = ${today}::date AND run_id = ${eagleRunId}
        `;

        if (!rawPlanRow) throw new Error("expected opened plan row");

        // 2a. openSourceCensus STILL rejects priorAccepted mismatch!
        expect(
          Result.isFailure(
            yield* Effect.result(openSourceCensus({ ...rawPlanRow.plan, priorAccepted: 498 })),
          ),
        ).toBe(true);

        // 2b. openSourceCensus STILL rejects immutable field mutation (expected.unique)!
        expect(
          Result.isFailure(
            yield* Effect.result(
              openSourceCensus({
                ...rawPlanRow.plan,
                expected: { ...rawPlanRow.plan.expected, unique: 499 },
              }),
            ),
          ),
        ).toBe(true);

        // --- 3. R3-A P2 #4: Transient paused_source during publish returns kind:"paused" (NOT rejected!) ---
        yield* sql`
          UPDATE inventory.source_pause
          SET owner_paused = '["urgiis"]'::jsonb, captured_at = ${anchoredStart}
          WHERE singleton = true
        `;

        const pausedAttempt = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "urgiis:eagle",
            runId: eagleRunId,
            manifest: eagleManifest,
            day: today,
            attempt: 2,
            planStartedAt: anchoredStart,
          }),
          bucket,
          checkpointStateStore,
        });

        expect(pausedAttempt).toEqual({ kind: "paused", error: "Source urgiis is paused." });

        // Unpause -> same-run retry refreshes priorAccepted from 500 -> 498 and PUBLISHES cleanly!
        yield* sql`
          UPDATE inventory.source_pause
          SET owner_paused = '[]'::jsonb, captured_at = ${anchoredStart + 1_000}
          WHERE singleton = true
        `;

        const retriedPublish = yield* publishAutonomousManifest({
          permit: makeTestPermit({
            runnerKey: "urgiis:eagle",
            runId: eagleRunId,
            manifest: eagleManifest,
            day: today,
            attempt: 2,
            planStartedAt: anchoredStart,
          }),
          bucket,
          checkpointStateStore,
        });

        expect(retriedPublish).toEqual({ kind: "published", accepted: 500 });

        // Terminal cursor saved with intact eagleStatePath, AND R2 state object still exists!
        const savedTenantCursor = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({ checkpointStatePath: Schema.optionalKey(Schema.String) }),
          ),
        )(store.get("terminal-cursor/v1/urgiis:eagle.json") ?? "{}");

        expect(savedTenantCursor.checkpointStatePath).toBe(eagleStatePath);
        expect(store.get(eagleStatePath)).toBe("gzip:eagle-terminal-state");

        // Committed plan MUST remain immutable even if refreshOpenSourceCensusPriorAccepted runs after commit!
        const [committedBefore] = yield* sql<{ plan: Parameters<typeof openSourceCensus>[0] }>`
          SELECT plan FROM inventory.source_census
          WHERE source = 'urgiis' AND day = ${today}::date AND run_id = ${eagleRunId}
        `;

        expect(committedBefore?.plan.priorAccepted).toBe(498);

        if (committedBefore) {
          const noopPlan = yield* refreshOpenSourceCensusPriorAccepted({
            source: committedBefore.plan.source,
            day: committedBefore.plan.day,
            runId: committedBefore.plan.runId,
            closureSha256: committedBefore.plan.closureSha256,
          });

          expect(noopPlan.priorAccepted).toBe(498);
        }

        const [committedAfter] = yield* sql<{ plan: { priorAccepted: number } }>`
          SELECT plan FROM inventory.source_census
          WHERE source = 'urgiis' AND day = ${today}::date AND run_id = ${eagleRunId}
        `;

        expect(committedAfter?.plan.priorAccepted).toBe(498);

        // --- 4. Overlapping-retry PGlite regressions (Reviewer A P2-1) ---
        // (a) Attempt 1 commits (changing live count from 50 to 48) while Attempt 2 retries -> both return published!
        const seedSourceLive50 = (src: "aero" | "byot", yardCode: string, vinPrefix: string) =>
          Effect.gen(function* () {
            yield* sql`DELETE FROM inventory.vehicle WHERE source = ${src}`;
            yield* sql`DELETE FROM search.vehicle WHERE source = ${src}`;
            yield* sql`DELETE FROM inventory.source_census_vehicle WHERE source = ${src}`;
            yield* sql`DELETE FROM inventory.source_census_observation WHERE source = ${src}`;
            yield* sql`DELETE FROM inventory.source_census_yard WHERE source = ${src}`;
            yield* sql`DELETE FROM inventory.source_census_part WHERE source = ${src}`;
            yield* sql`DELETE FROM inventory.source_census_published_yard WHERE source = ${src}`;
            yield* sql`DELETE FROM inventory.source_census WHERE source = ${src}`;
            yield* sql`DELETE FROM inventory.source_census_baseline WHERE source = ${src}`;
            yield* sql`DELETE FROM inventory.ingestion_source_day WHERE source = ${src}`;

            yield* seedSourceCensusBaseline({
              source: src,
              runId: `seed-${src}-overlap`,
              publishedAt: yesterdayStart - 86_400_000,
              accepted: 50,
              sha256: "b".repeat(64),
              yards: [{ code: yardCode, accepted: 50 }],
            });

            const yVehicles = Array.from({ length: 50 }, (_, i) => ({
              ...makeVehicle(
                "aero",
                `${vinPrefix}${String(i).padStart(9, "0")}`,
                yardCode,
                yesterday,
              ),
              source: src,
            }));

            const yRun = `auto-${src}-${yesterday}-seed50`;
            const yPart = `progress/v2/${yesterday}/${src}/parts/${yRun}-p0.json`;
            const yMan = `progress/v2/${yesterday}/${src}/complete-${yRun}.json`;

            putText(
              yPart,
              JSON.stringify({
                source: src,
                status: "paused",
                terminal: false,
                cursor: null,
                pagesProcessed: 1,
                raw: 50,
                processed: 50,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: yVehicles,
                yards: [{ ...makeYard("aero", yardCode), source: src }],
                observedVins: yVehicles.map((v) => ({ vin: v.vin, locationCode: yardCode })),
                errors: [],
              }),
            );
            putText(
              yMan,
              JSON.stringify({
                version: 1,
                runnerKey: src,
                source: src,
                day: yesterday,
                runId: yRun,
                parts: [yPart],
                cursor: { done: true },
              }),
            );

            const pub50 = yield* publishAutonomousManifest({
              permit: makeTestPermit({
                runnerKey: src,
                runId: yRun,
                manifest: yMan,
                day: yesterday,
                attempt: 1,
                planStartedAt: yesterdayStart + 3_600_000,
              }),
              bucket,
            });

            expect(pub50).toEqual({ kind: "published", accepted: 50 });

            const tVehicles = yVehicles.slice(0, 48).map((v) => ({
              ...v,
              availableDate: `${today}T00:00:00.000Z`,
            }));

            const tRun = `auto-${src}-${today}-overlap-48`;
            const tPart = `progress/v2/${today}/${src}/parts/${tRun}-p0.json`;
            const tMan = `progress/v2/${today}/${src}/complete-${tRun}.json`;

            putText(
              tPart,
              JSON.stringify({
                source: src,
                status: "paused",
                terminal: false,
                cursor: null,
                pagesProcessed: 1,
                raw: 48,
                processed: 48,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: tVehicles,
                yards: [{ ...makeYard("aero", yardCode), source: src }],
                observedVins: tVehicles.map((v) => ({ vin: v.vin, locationCode: yardCode })),
                errors: [],
              }),
            );
            putText(
              tMan,
              JSON.stringify({
                version: 1,
                runnerKey: src,
                source: src,
                day: today,
                runId: tRun,
                parts: [tPart],
                cursor: { done: true },
              }),
            );

            return { tRun, tPart, tMan };
          });

        const makeGate = () => {
          let resolve = () => {};

          const promise = new Promise<void>((r) => {
            resolve = r;
          });

          return { promise, resolve };
        };

        const overlapA = yield* seedSourceLive50("aero", "aero-main", "3HGCM500");
        yield* Effect.sleep(10);
        const overlapStartA = Date.now();

        const a1Entered = makeGate();
        const a2AtChunk = makeGate();
        const a1Done = makeGate();

        const bucketA2: StreamingAutonomousBucket = {
          ...bucket,
          get: (k) =>
            k === overlapA.tPart
              ? Effect.gen(function* () {
                  a2AtChunk.resolve();
                  yield* Effect.promise(() => a1Done.promise);

                  return yield* bucket.get(k);
                })
              : bucket.get(k),
        };

        const [resA1, resA2] = yield* Effect.all(
          [
            publishAutonomousManifest({
              permit: makeTestPermit({
                runnerKey: "aero",
                runId: overlapA.tRun,
                manifest: overlapA.tMan,
                day: today,
                attempt: 1,
                planStartedAt: overlapStartA,
              }),
              bucket,
              withPublishLock: (fn) =>
                Effect.gen(function* () {
                  a1Entered.resolve();
                  yield* Effect.promise(() => a2AtChunk.promise);

                  return yield* fn;
                }),
            }).pipe(Effect.ensuring(Effect.sync(a1Done.resolve))),
            Effect.promise(() => a1Entered.promise).pipe(
              Effect.andThen(
                publishAutonomousManifest({
                  permit: makeTestPermit({
                    runnerKey: "aero",
                    runId: overlapA.tRun,
                    manifest: overlapA.tMan,
                    day: today,
                    attempt: 2,
                    planStartedAt: overlapStartA,
                  }),
                  bucket: bucketA2,
                }),
              ),
            ),
          ],
          { concurrency: 2 },
        );

        expect(resA1).toEqual({ kind: "published", accepted: 48 });
        expect(resA2).toEqual({ kind: "published", accepted: 48 });

        // (b) Attempt 1 commits (changing live count from 50 to 48) and dies BEFORE recording completion ->
        // Attempt 2 returns published (NOT rejected) with published=true and validation_rejected=false!
        const overlapB = yield* seedSourceLive50("aero", "aero-main", "4HGCM500");
        yield* Effect.sleep(10);
        const overlapStartB = Date.now();

        const b1Entered = makeGate();
        const b2AtChunk = makeGate();
        const b1Died = makeGate();

        const bucketB2: StreamingAutonomousBucket = {
          ...bucket,
          get: (k) =>
            k === overlapB.tPart
              ? Effect.gen(function* () {
                  b2AtChunk.resolve();
                  yield* Effect.promise(() => b1Died.promise);

                  return yield* bucket.get(k);
                })
              : bucket.get(k),
        };

        const [exitB1, resB2] = yield* Effect.all(
          [
            publishAutonomousManifest({
              permit: makeTestPermit({
                runnerKey: "aero",
                runId: overlapB.tRun,
                manifest: overlapB.tMan,
                day: today,
                attempt: 1,
                planStartedAt: overlapStartB,
              }),
              bucket,
              withPublishLock: (fn) =>
                Effect.gen(function* () {
                  b1Entered.resolve();
                  yield* Effect.promise(() => b2AtChunk.promise);
                  yield* fn;

                  // Simulate worker dying right after Postgres COMMIT before recordAttemptPublished!
                  return yield* Effect.interrupt;
                }),
            }).pipe(
              Effect.exit,
              Effect.tap(() =>
                Effect.gen(function* () {
                  // Model hard Worker death right after COMMIT (no onExit finalizer ran):
                  // source_census has receipt IS NOT NULL while ingestion_source_day stays uncommitted.
                  yield* sql`UPDATE inventory.ingestion_source_day
                    SET last_completed_at = NULL, last_error = NULL
                    WHERE source = 'aero' AND day = ${today}::date`;

                  const [dayMid] = yield* sql<{
                    published: boolean;
                    last_completed_at: number | null;
                  }>`SELECT published, last_completed_at FROM inventory.ingestion_source_day
                    WHERE source = 'aero' AND day = ${today}::date`;

                  const [censusMid] = yield* sql<{ receipt: unknown }>`
                    SELECT receipt FROM inventory.source_census
                    WHERE source = 'aero' AND day = ${today}::date AND run_id = ${overlapB.tRun}`;

                  expect(dayMid?.published).toBe(false);
                  expect(dayMid?.last_completed_at).toBeNull();
                  expect(censusMid?.receipt).not.toBeNull();
                  b1Died.resolve();
                }),
              ),
            ),
            Effect.promise(() => b1Entered.promise).pipe(
              Effect.andThen(
                publishAutonomousManifest({
                  permit: makeTestPermit({
                    runnerKey: "aero",
                    runId: overlapB.tRun,
                    manifest: overlapB.tMan,
                    day: today,
                    attempt: 2,
                    planStartedAt: overlapStartB,
                  }),
                  bucket: bucketB2,
                }),
              ),
            ),
          ],
          { concurrency: 2 },
        );

        expect(exitB1._tag).toBe("Failure");
        expect(resB2).toEqual({ kind: "published", accepted: 48 });

        const [aeroDayAfter] = yield* sql<{
          published: boolean;
          validation_rejected: boolean;
        }>`SELECT published, validation_rejected FROM inventory.ingestion_source_day
          WHERE source = 'aero' AND day = ${today}::date`;

        expect(aeroDayAfter).toEqual({ published: true, validation_rejected: false });
      }).pipe(Effect.provide(clientLayer)),
    );
  }, 120_000);

  test("Opus R3-B P2 #1: DO runtime merges Kernel spend idempotently on cooldown, failed, and HELD_FAILED callbacks and non-published manifests", async () => {
    const { storage, getAlarmAt, clearAlarm } = createMemoryDoStorage();
    let nowMs = T0;
    let seq = 0;

    const r2 = new Map<string, string>();

    const getBucketObj = (k: string) =>
      Effect.sync(() => {
        const text = r2.get(k);

        return text === undefined
          ? null
          : {
              body: Stream.make(new TextEncoder().encode(text)),
              text: () => Effect.succeed(text),
              etag: `etag-${text.length}`,
              httpMetadata: { contentType: "application/json" },
            };
      });

    const handoffBucket: HandoffBucket = {
      get: getBucketObj,
      put: (k, value) =>
        Effect.sync(() => {
          const text = value instanceof Uint8Array ? new TextDecoder().decode(value) : value;
          r2.set(k, text);

          return { etag: `etag-${text.length}` };
        }),
      delete: (k) =>
        Effect.sync(() => {
          for (const key of Array.isArray(k) ? k : [k]) r2.delete(key);
        }),
      list: () => Effect.succeed({ objects: [], truncated: false }),
    };

    const streamingBucket: StreamingAutonomousBucket = {
      get: getBucketObj,
      put: (k, stream) =>
        Stream.runCollect(stream).pipe(
          Effect.map((chunks) => {
            const text = new TextDecoder().decode(Buffer.concat([...chunks]));
            r2.set(k, text);

            return { etag: `etag-${text.length}` };
          }),
        ),
      delete: (k) =>
        Effect.sync(() => {
          r2.delete(k);
        }),
    };

    const rt = createAutonomousDoRuntime({
      storage,
      bucket: streamingBucket,
      kernelUsageStore: {
        merge: (source, month, events) =>
          mergeKernelUsageEntries(handoffBucket, source, month, events).pipe(Effect.asVoid),
      },
      now: () => Effect.sync(() => nowMs),
      utcDay: () => DAY,
      enabledRunners: () => ["upullrparts", "six03", "citymotors"],
      queryCommittedRunIds: () => Effect.succeed(new Set()),
      leaseFactory: (k, d) => {
        seq += 1;

        return {
          runnerKey: k,
          day: d,
          runId: `auto-${k}-${d}-${seq}`,
          leaseToken: `tok-${seq}`,
        };
      },
      dispatchEffect: () => Effect.void,
      reportProvider: () => Effect.void,
    });

    const month = "2026-12";

    const ev1 = {
      id: "kern-sess-1",
      source: "upullrparts",
      mode: "headless" as const,
      startedAt: T0 + 1_000,
      endedAt: null,
    };

    const ev1Ended = { ...ev1, endedAt: T0 + 30_000 };

    const ev2 = {
      id: "kern-sess-2",
      source: "upullrparts",
      mode: "headful" as const,
      startedAt: T0 + 100_000,
      endedAt: T0 + 140_000,
    };

    const ev3 = {
      id: "kern-sess-3",
      source: "upullrparts",
      mode: "headless" as const,
      startedAt: T0 + 9_000_000,
      endedAt: T0 + 9_050_000,
    };

    // 1. decodeAutonomousCallback preserves kernelUsageEvents on cooldown & failed callbacks.
    const decodedCooldown = decodeAutonomousCallback(
      "cooldown",
      JSON.stringify({
        runnerKey: "upullrparts",
        runId: "r-dec",
        leaseToken: "t-dec",
        retryMs: 60_000,
        mode: "refusal",
        cp: null,
        kernelUsageEvents: [ev1],
      }),
    );

    expect(decodedCooldown?.cb).toEqual({
      kind: "cooldown",
      retryMs: 60_000,
      mode: "refusal",
      cp: null,
      kernelUsageEvents: [ev1],
    });

    // 2. Cooldown callback merges ev1 into monthly ledger immediately on alarm.
    await Effect.runPromise(rt.trigger(["upullrparts"], DAY));

    const run1 = (await Effect.runPromise(rt.status())).runners.find(
      ([k]) => k === "upullrparts",
    )?.[1];

    if (run1?.tag !== "RUNNING") throw new Error("expected upullrparts RUNNING");

    const cb1 = await Effect.runPromise(
      rt.callback(run1.lease, {
        kind: "cooldown",
        retryMs: 60_000,
        mode: "refusal",
        cp: `progress/v2/${DAY}/upullrparts/checkpoint.json#1`,
        kernelUsageEvents: [ev1],
      }),
    );

    expect(cb1.status).toBe(200);

    // Duplicate callback with stale lease is rejected 409 and cannot double-count.
    const dupCb1 = await Effect.runPromise(
      rt.callback(run1.lease, {
        kind: "cooldown",
        retryMs: 60_000,
        mode: "refusal",
        cp: `progress/v2/${DAY}/upullrparts/checkpoint.json#1`,
        kernelUsageEvents: [ev1],
      }),
    );

    expect(dupCb1.status).toBe(409);

    clearAlarm();
    await Effect.runPromise(rt.alarm());

    const afterCooldown = await Effect.runPromise(
      readKernelUsageEntries(handoffBucket, "upullrparts", month),
    );

    expect(afterCooldown).toEqual({ status: "found", entries: [ev1] });

    // 3. Resume after cooldown -> fail 3 times to HELD_FAILED, carrying [ev1Ended, ev2] then [ev1Ended, ev2, ev3].
    nowMs += 65_000;
    clearAlarm();
    await Effect.runPromise(rt.alarm());

    const run2 = (await Effect.runPromise(rt.status())).runners.find(
      ([k]) => k === "upullrparts",
    )?.[1];

    if (run2?.tag !== "RUNNING") throw new Error("expected upullrparts RUNNING attempt 2");

    await Effect.runPromise(
      rt.callback(run2.lease, {
        kind: "failed",
        error: "session crash 1",
        cp: `progress/v2/${DAY}/upullrparts/checkpoint.json#2`,
        kernelUsageEvents: [ev1Ended, ev2],
      }),
    );
    clearAlarm();
    await Effect.runPromise(rt.alarm());

    const afterFail1 = await Effect.runPromise(
      readKernelUsageEntries(handoffBucket, "upullrparts", month),
    );

    // Idempotent merge: ev1 updated with endedAt (NOT duplicated), ev2 added.
    expect(afterFail1).toEqual({ status: "found", entries: [ev1Ended, ev2] });

    // Advance through 2 more failed attempts -> stays in COOLDOWN past 3 failures (no 3-try cap)
    // and still merges Kernel spend idempotently.
    for (const [idx, events] of [
      [2, [ev1Ended, ev2]],
      [3, [ev1Ended, ev2, ev3]],
    ] as const) {
      nowMs = (getAlarmAt() ?? nowMs + 7_200_000) + 1_000;
      clearAlarm();
      await Effect.runPromise(rt.alarm());

      const r = (await Effect.runPromise(rt.status())).runners.find(
        ([k]) => k === "upullrparts",
      )?.[1];

      if (r?.tag !== "RUNNING") throw new Error(`expected upullrparts RUNNING attempt ${idx}`);

      await Effect.runPromise(
        rt.callback(r.lease, {
          kind: "failed",
          error: `session crash ${idx}`,
          cp: `progress/v2/${DAY}/upullrparts/checkpoint.json#${idx + 1}`,
          kernelUsageEvents: events,
        }),
      );
      clearAlarm();
      await Effect.runPromise(rt.alarm());
    }

    const afterThirdUpull = (await Effect.runPromise(rt.status())).runners.find(
      ([k]) => k === "upullrparts",
    )?.[1];

    expect(afterThirdUpull?.tag).toBe("COOLDOWN");

    // 4th failure near UTC midnight settles to HELD_FAILED and keeps merged Kernel spend intact.
    nowMs = Date.parse(`${DAY}T23:00:00Z`);
    clearAlarm();
    await Effect.runPromise(rt.alarm());

    const run4 = (await Effect.runPromise(rt.status())).runners.find(
      ([k]) => k === "upullrparts",
    )?.[1];

    if (run4?.tag !== "RUNNING") throw new Error("expected upullrparts RUNNING attempt 4");

    await Effect.runPromise(
      rt.callback(run4.lease, {
        kind: "failed",
        error: "session crash 4",
        cp: `progress/v2/${DAY}/upullrparts/checkpoint.json#5`,
        kernelUsageEvents: [ev1Ended, ev2, ev3],
      }),
    );
    clearAlarm();
    await Effect.runPromise(rt.alarm());

    const finalUpull = (await Effect.runPromise(rt.status())).runners.find(
      ([k]) => k === "upullrparts",
    )?.[1];

    expect(finalUpull?.tag).toBe("HELD_FAILED");

    const afterHeldFailed = await Effect.runPromise(
      readKernelUsageEntries(handoffBucket, "upullrparts", month),
    );

    expect(afterHeldFailed).toEqual({ status: "found", entries: [ev1Ended, ev2, ev3] });

    // 4. Metered run that reaches complete but fails publish MAX_PUBLISH_ATTEMPTS (4) times ->
    //    hits 15s, 30s, 60s backoff alarms, settles to HELD_FAILED, and merges checkpoint Kernel usage!
    await Effect.runPromise(rt.trigger(["six03"], DAY));
    const sixRun = (await Effect.runPromise(rt.status())).runners.find(([k]) => k === "six03")?.[1];

    if (sixRun?.tag !== "RUNNING") throw new Error("expected six03 RUNNING");

    const sixEv = {
      id: "kern-six03-pub-fail",
      source: "six03",
      mode: "headless" as const,
      startedAt: nowMs + 1_000,
      endedAt: nowMs + 45_000,
    };

    const sixPartKey = `progress/v2/${DAY}/six03/parts/${sixRun.lease.runId}-p0.json`;
    const sixManifestKey = `progress/v2/${DAY}/six03/complete-${sixRun.lease.runId}.json`;

    r2.set(
      `progress/v2/${DAY}/six03/checkpoint.json`,
      JSON.stringify({
        parts: [sixPartKey],
        kernelUsageEvents: [sixEv],
      }),
    );
    r2.set(
      sixManifestKey,
      JSON.stringify({
        version: 1,
        runnerKey: "six03",
        source: "six03",
        day: DAY,
        runId: sixRun.lease.runId,
        parts: [sixPartKey],
      }),
    );

    await Effect.runPromise(
      rt.callback(sixRun.lease, { kind: "complete", manifest: sixManifestKey }),
    );

    // Exhaust all MAX_PUBLISH_ATTEMPTS (4) publish attempts (delays 15s, 30s, 60s cap) -> HELD_FAILED.
    expect(MAX_PUBLISH_ATTEMPTS).toBe(4);

    for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt += 1) {
      nowMs = Math.max(nowMs, getAlarmAt() ?? nowMs);
      clearAlarm();
      await Effect.runPromise(rt.alarm());
      const pub = (await Effect.runPromise(rt.status())).activePublish;

      if (!pub) throw new Error(`expected six03 activePublish attempt ${attempt}`);

      await Effect.runPromise(
        rt.publishResult(makeTestPermit(pub), {
          kind: "held_failed",
          error: `publish err ${attempt}`,
        }),
      );

      if (attempt < MAX_PUBLISH_ATTEMPTS) {
        const expectedDelay = Math.min(
          PUBLISH_RETRY_MAX_DELAY_MS,
          PUBLISH_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
        );

        const nextAlarm = getAlarmAt();
        expect(nextAlarm).toBe(nowMs + expectedDelay);
        nowMs = nextAlarm ?? nowMs + PUBLISH_PAUSED_RETRY_DELAY_MS;
      }
    }

    clearAlarm();
    await Effect.runPromise(rt.alarm());

    const finalSix = (await Effect.runPromise(rt.status())).runners.find(
      ([k]) => k === "six03",
    )?.[1];

    expect(finalSix?.tag).toBe("HELD_FAILED");

    const sixLedger = await Effect.runPromise(
      readKernelUsageEntries(handoffBucket, "six03", month),
    );

    expect(sixLedger).toEqual({ status: "found", entries: [sixEv] });

    // 5. Reviewer B P2 #2: Crash before first checkpoint heartbeat (last heartbeat had cp: null)
    //    while checkpoint.json holds a paid session -> watchdog recovery still merges spend into ledger!
    await Effect.runPromise(rt.trigger(["citymotors"], DAY));

    const cityRun = (await Effect.runPromise(rt.status())).runners.find(
      ([k]) => k === "citymotors",
    )?.[1];

    if (cityRun?.tag !== "RUNNING") throw new Error("expected citymotors RUNNING");

    await Effect.runPromise(rt.callback(cityRun.lease, { kind: "heartbeat", prog: 0, cp: null }));

    const cityEv = {
      id: "kern-city-pre-beat-crash",
      source: "citymotors",
      mode: "headless" as const,
      startedAt: nowMs + 2_000,
      endedAt: nowMs + 25_000,
    };

    r2.set(
      `progress/v2/${DAY}/citymotors/checkpoint.json`,
      JSON.stringify({
        parts: [`progress/v2/${DAY}/citymotors/parts/${cityRun.lease.runId}-p0.json`],
        kernelUsageEvents: [cityEv],
      }),
    );

    nowMs += WATCHDOG_HEARTBEAT_TIMEOUT_MS + 1_000;
    clearAlarm();
    await Effect.runPromise(rt.alarm());

    const cityLedger = await Effect.runPromise(
      readKernelUsageEntries(handoffBucket, "citymotors", month),
    );

    expect(cityLedger).toEqual({ status: "found", entries: [cityEv] });
  });
});
