import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { EffectHostScheduler } from "@anomaly/tear/host/effect";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Fiber, Schema, Stream } from "effect";
import {
  canStartAutonomousRunner,
  filterLegacyEnabledSources,
  MAX_AUTONOMOUS_DRAIN_TTL_MS,
  MAX_COOLDOWNS_PER_DAY,
  MAX_FAILURE_ATTEMPTS,
  MAX_LAUNCH_TIMEOUTS_PER_DAY,
  MAX_PUBLISH_ATTEMPTS,
  MAX_TOTAL_CRASH_RESTARTS_PER_DAY,
  MAX_ZERO_PROGRESS_CRASH_RESTARTS,
  mintRunLease,
  projectSourceDayRollup,
  PUBLISH_TIMEOUT_MS,
  sanitizeAutonomousSegment,
  sourceOfRunnerKey,
  tenantOfRunnerKey,
  WATCHDOG_HEARTBEAT_TIMEOUT_MS,
  WATCHDOG_INTERVAL_MS,
  type ActiveRunLease,
  type AutonomousRunnerKey,
  type AutonomousRunnerState,
  type CoordinatorEffect,
  type CoordinatorSnapshot,
  type PublishPermit,
  type ScopedStorageGrant,
} from "./autonomous-coordinator.ts";
import {
  createAutonomousDoRuntime,
  DO_META_KEY,
  DO_RUNNER_PREFIX,
  type AutonomousDoStorage,
  type PersistedDoValue,
  type StreamingAutonomousBucket,
} from "./autonomous-do.ts";
import { IngestionDay, type IngestionSourceDay } from "./contracts.ts";
import {
  extractTenantTerminalState,
  mergeTenantsIntoMonolithicState,
  packCensusState,
  tenantTerminalCursorKey,
  type UrgiisPackedStateInput,
} from "./urgiis-terminal-bridge.ts";

const DAY1 = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
const DAY2 = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");
const T0 = Date.parse("2026-12-27T23:45:00Z");
const RUNNERS: readonly AutonomousRunnerKey[] = ["aero", "urgiis:eagle"];
const LEGACY_ENABLED: readonly IngestionSource[] = ["aero", "urgiis"];

const SEED_MONO: UrgiisPackedStateInput = {
  packedState: packCensusState({
    version: 1,
    tenants: [
      { code: "eagle", scope: "eagle-v1", acceptedAt: T0 - 86_400_000, entries: [{ id: "e1" }] },
      { code: "fitz", scope: "fitz-v1", acceptedAt: T0 - 86_400_000, entries: [{ id: "f1" }] },
    ],
  }),
};

type ContainerId = "c1" | "c2";

interface StoredObject {
  readonly kind: "part" | "checkpoint" | "manifest";
  readonly runId: string;
  readonly writtenWithLiveLease: boolean;
  readonly parts: readonly string[];
}

interface PublishedEntry {
  readonly runnerKey: AutonomousRunnerKey;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly manifestKey: string;
  readonly partKeys: readonly string[];
}

interface ContainerNode {
  readonly id: ContainerId;
  activeLease: ActiveRunLease | null;
  readonly staleLeases: ActiveRunLease[];
  committedParts: string[];
  drainRequested: boolean;
}

interface TrialCluster {
  readonly sched: EffectHostScheduler;
  readonly bug?: string;
  readonly doStore: Map<string, PersistedDoValue>;
  alarmAt: number | null;
  isolateGen: number;
  runtime: ReturnType<typeof createAutonomousDoRuntime> | null;
  lastSnap: CoordinatorSnapshot;
  nowMs: number;
  leaseSeq: number;
  partSeq: number;
  readonly callbackFibers: Set<number>;
  publishesThisAlarm: number;
  maxPublishesPerAlarm: number;
  callbackInlineEffects: number;
  alarmsFired: number;
  inFlightPublish: PublishPermit | null;
  publishCommitInFlight: boolean;
  settling: boolean;
  autonomousConfig: readonly AutonomousRunnerKey[];
  readonly legacyDays: Map<string, IngestionSourceDay>;
  readonly r2: Map<string, StoredObject>;
  readonly containers: { c1: ContainerNode; c2: ContainerNode };
  readonly published: PublishedEntry[];
  readonly committedInPostgres: Set<string>;
  readonly terminalRunIds: Set<string>;
  readonly completedManifestsEver: Map<
    string,
    {
      readonly runnerKey: AutonomousRunnerKey;
      readonly day: typeof IngestionDay.Type;
      readonly runId: string;
      readonly key: string;
    }
  >;
  eagleTerminalState: UrgiisPackedStateInput | null;
  zombieRejectedCount: number;
  orphanPartsCreated: number;
  lostCallbacksInduced: number;
  drainDeployCycles: number;
  publishFailuresInduced: number;
  legacyBlockedCount: number;
  restartsInduced: number;
  publishTimeoutRecovered: number;
  midnightCrossings: number;
  drainQueuedTriggers: number;
  failedCallbacksInduced: number;
  cooldownRefusalsInduced: number;
  noCpCrashesInduced: number;
  lostStartTimeoutsInduced: number;
  midnightPendingLaunched: number;
  liveLeaseViolation: string | null;
  doubleCommitViolation: string | null;
  lostStartBurnedCrashViolation: string | null;
}

type CoordAct =
  | { readonly op: "start"; readonly runnerKey: AutonomousRunnerKey }
  | { readonly op: "double_start"; readonly runnerKey: AutonomousRunnerKey }
  | { readonly op: "legacy_start"; readonly source: IngestionSource }
  | { readonly op: "flip_autonomous_env" }
  | { readonly op: "coordinator_restart" }
  | { readonly op: "cross_midnight" }
  | { readonly op: "heartbeat_lost" }
  | { readonly op: "drain" }
  | { readonly op: "deploy" }
  | { readonly op: "publish_succeed" }
  | { readonly op: "publish_fail" }
  | { readonly op: "publish_timeout"; readonly committedBeforeTimeout: boolean }
  | { readonly op: "watchdog" }
  | { readonly op: "settle_to_end" };

type ContainerAct =
  | { readonly op: "write_part_and_checkpoint" }
  | { readonly op: "crash_between_part_and_manifest" }
  | { readonly op: "crash_prog_without_checkpoint" }
  | { readonly op: "heartbeat" }
  | { readonly op: "complete" }
  | { readonly op: "complete_callback_lost" }
  | { readonly op: "container_failed" }
  | { readonly op: "cooldown_refusal" }
  | { readonly op: "flush_drain" }
  | { readonly op: "zombie_write_old_lease" };

type Act =
  | { readonly target: "coordinator"; readonly action: CoordAct }
  | { readonly target: ContainerId; readonly action: ContainerAct };

interface Reply {
  readonly ok: boolean;
  readonly detail: string;
}

interface CoordSnap {
  readonly day: typeof IngestionDay.Type;
  readonly nowMs: number;
  readonly draining: boolean;
  readonly runnerTags: ReadonlyArray<
    readonly [
      AutonomousRunnerKey,
      { readonly tag: string; readonly day: typeof IngestionDay.Type | null },
    ]
  >;
  readonly activePublishKey: AutonomousRunnerKey | null;
  readonly pendingTriggerCount: number;
  readonly terminalRunIds: readonly string[];
  readonly published: readonly PublishedEntry[];
  readonly legacyOwnedByDay: ReadonlyArray<readonly [IngestionSource, typeof IngestionDay.Type]>;
  readonly autonomousClaimedByDay: ReadonlyArray<
    readonly [AutonomousRunnerKey, typeof IngestionDay.Type]
  >;
  readonly r2PartMeta: ReadonlyArray<
    readonly [string, { readonly runId: string; readonly writtenWithLiveLease: boolean }]
  >;
  readonly completedManifestsEver: ReadonlyArray<
    readonly [
      string,
      {
        readonly runnerKey: AutonomousRunnerKey;
        readonly day: typeof IngestionDay.Type;
        readonly runId: string;
        readonly key: string;
      },
    ]
  >;
  readonly eagleBridgeValid: boolean;
  readonly zombieRejectedCount: number;
  readonly orphanPartsCreated: number;
  readonly lostCallbacksInduced: number;
  readonly drainDeployCycles: number;
  readonly publishFailuresInduced: number;
  readonly legacyBlockedCount: number;
  readonly restartsInduced: number;
  readonly publishTimeoutRecovered: number;
  readonly midnightCrossings: number;
  readonly drainQueuedTriggers: number;
  readonly failedCallbacksInduced: number;
  readonly cooldownRefusalsInduced: number;
  readonly noCpCrashesInduced: number;
  readonly lostStartTimeoutsInduced: number;
  readonly midnightPendingLaunched: number;
  readonly maxPublishesPerAlarm: number;
  readonly callbackInlineEffects: number;
  readonly alarmsFired: number;
  readonly liveLeaseViolation: string | null;
  readonly doubleCommitViolation: string | null;
  readonly lostStartBurnedCrashViolation: string | null;
}

interface ContainerSnap {
  readonly id: ContainerId;
  readonly activeRunId: string | null;
  readonly activeRunnerKey: AutonomousRunnerKey | null;
  readonly staleLeaseCount: number;
  readonly drainRequested: boolean;
}

interface ModelState {
  settled: boolean;
}

function makeContainer(id: ContainerId): ContainerNode {
  return {
    id,
    activeLease: null,
    staleLeases: [],
    committedParts: [],
    drainRequested: false,
  };
}

let activeCluster: { readonly seed: bigint; readonly cluster: TrialCluster } | null = null;

function utcDayOf(ms: number): typeof IngestionDay.Type {
  return ms >= Date.parse("2026-12-28T00:00:00Z") ? DAY2 : DAY1;
}

function pickContainer(c: TrialCluster, runnerKey: AutonomousRunnerKey): ContainerNode {
  const { c1, c2 } = c.containers;

  if (c1.activeLease === null) return c1;

  if (c2.activeLease === null) return c2;

  return c1.activeLease.runnerKey === runnerKey ? c1 : c2;
}

function retireContainer(node: ContainerNode) {
  if (node.activeLease !== null) {
    node.staleLeases.push(node.activeLease);
    node.activeLease = null;
    node.drainRequested = false;
  }
}

function readCommittedParts(
  c: TrialCluster,
  day: typeof IngestionDay.Type,
  runnerKey: AutonomousRunnerKey,
): string[] {
  const ck = c.r2.get(`progress/v2/${day}/${runnerKey}/checkpoint.json`);

  return ck?.kind === "checkpoint" ? [...ck.parts] : [];
}

function applyEffect(c: TrialCluster, eff: CoordinatorEffect) {
  const curId = Fiber.getCurrent()?.id;

  if (curId !== undefined && c.callbackFibers.has(curId)) c.callbackInlineEffects += 1;

  if (eff.tag === "DestroyContainer") {
    for (const node of [c.containers.c1, c.containers.c2]) {
      if (node.activeLease?.runId === eff.runId) retireContainer(node);
    }
  } else if (eff.tag === "RequestCheckpointAndStop") {
    for (const node of [c.containers.c1, c.containers.c2]) {
      if (node.activeLease?.runId === eff.runId) node.drainRequested = true;
    }
  } else if (eff.tag === "StartContainer") {
    if ([c.containers.c1, c.containers.c2].some((n) => n.activeLease?.runId === eff.lease.runId)) {
      return;
    }

    const target = pickContainer(c, eff.lease.runnerKey);

    if (target.activeLease !== null) retireContainer(target);

    target.activeLease = eff.lease;
    target.drainRequested = false;
    target.committedParts = readCommittedParts(c, eff.lease.day, eff.lease.runnerKey);
  } else if (eff.tag === "StartPublish") {
    c.publishesThisAlarm += 1;
    c.maxPublishesPerAlarm = Math.max(c.maxPublishesPerAlarm, c.publishesThisAlarm);
    c.inFlightPublish = eff.permit;
  }
}

function makeStorage(c: TrialCluster, gen: number): AutonomousDoStorage {
  return {
    getMeta: () =>
      Effect.sync(() => {
        const v = c.doStore.get(DO_META_KEY);

        return v && !("tag" in v) ? structuredClone(v) : undefined;
      }),
    listRunners: () =>
      Effect.sync(() => {
        const out = new Map<string, AutonomousRunnerState>();

        for (const [k, v] of c.doStore) {
          if (k.startsWith(DO_RUNNER_PREFIX) && "tag" in v) out.set(k, structuredClone(v));
        }

        return out;
      }),
    putBatch: (entries) =>
      Effect.sync(() => {
        if (gen !== c.isolateGen) return;

        for (const [k, v] of Object.entries(entries)) c.doStore.set(k, structuredClone(v));
      }),
    getAlarm: () => Effect.sync(() => c.alarmAt),
    setAlarm: (t) =>
      Effect.sync(() => {
        if (gen !== c.isolateGen) return;

        c.alarmAt = t;
      }),
  };
}

function makeBucket(c: TrialCluster): StreamingAutonomousBucket {
  return {
    put: () => Effect.void,
    get: (key) =>
      Effect.sync(() => {
        const obj = c.r2.get(key);

        if (obj === undefined) return null;

        return {
          body: Stream.empty,
          text: () => Effect.succeed(JSON.stringify(obj)),
        };
      }),
    delete: (keys) =>
      Effect.sync(() => {
        for (const k of Array.isArray(keys) ? keys : [keys]) c.r2.delete(k);
      }),
  };
}

function createRuntimeFor(c: TrialCluster, gen = c.isolateGen) {
  return createAutonomousDoRuntime({
    storage: makeStorage(c, gen),
    bucket: makeBucket(c),
    leaseFactory: (k, d, ms) => {
      c.leaseSeq += 1;

      return mintRunLease(
        k,
        d,
        ms,
        `s${c.leaseSeq}`,
        `tok-${c.leaseSeq}-${sanitizeAutonomousSegment(k)}`,
      );
    },
    now: () => Effect.sync(() => c.nowMs),
    utcDay: utcDayOf,
    enabledRunners: () => c.autonomousConfig,
    listLegacyDays: (d) => Effect.succeed([...c.legacyDays.values()].filter((r) => r.day === d)),
    queryCommittedRunIds: () => Effect.sync(() => new Set(c.committedInPostgres)),
    dispatchEffect: (eff) =>
      Effect.sync(() => {
        if (gen !== c.isolateGen) return;

        applyEffect(c, eff);
      }),
    reportProvider: () => Effect.void,
  });
}

function readSnapFromStore(c: TrialCluster): CoordinatorSnapshot {
  const metaVal = c.doStore.get(DO_META_KEY);
  const meta = metaVal && !("tag" in metaVal) ? metaVal : undefined;
  const runners: Array<readonly [AutonomousRunnerKey, AutonomousRunnerState]> = [];

  for (const [k, v] of c.doStore) {
    if (!k.startsWith(DO_RUNNER_PREFIX) || !("tag" in v)) continue;

    const rawKey = k.slice(DO_RUNNER_PREFIX.length);
    const match = RUNNERS.find((r) => r === rawKey);

    if (match) runners.push([match, v]);
  }

  return {
    day: meta?.day ?? utcDayOf(c.nowMs),
    drainUntil: meta?.drainUntil ?? null,
    activePublish: meta?.activePublish ?? null,
    publishQueue: meta?.publishQueue ?? [],
    pendingTriggers: meta?.pendingTriggers ?? [],
    runners,
  };
}

function recordTerminalProgress(
  c: TrialCluster,
  prevPending: ReadonlyMap<AutonomousRunnerKey, typeof IngestionDay.Type>,
) {
  const snap = readSnapFromStore(c);
  c.lastSnap = snap;
  const byKey = new Map(snap.runners);

  for (const [, r] of snap.runners) {
    if (r.tag === "PUBLISHED") c.terminalRunIds.add(r.runId);
  }

  for (const [, finished] of c.completedManifestsEver) {
    const r = byKey.get(finished.runnerKey);

    if (
      r !== undefined &&
      r.tag !== "IDLE" &&
      ((r.day === finished.day &&
        (r.tag === "PUBLISHED" || r.tag === "HELD_FAILED" || r.tag === "REJECTED")) ||
        r.day > finished.day)
    ) {
      c.terminalRunIds.add(finished.runId);
    }
  }

  const curPending = new Map(snap.pendingTriggers ?? []);

  for (const [k, pendingDay] of prevPending) {
    const r = byKey.get(k);

    if (!curPending.has(k) && r && r.tag !== "IDLE" && r.day === pendingDay)
      c.midnightPendingLaunched += 1;
  }
}

function getRuntime(c: TrialCluster) {
  if (c.runtime === null) c.runtime = createRuntimeFor(c);

  return c.runtime;
}

/** Fires the real DO alarm ONLY when scheduled and due (matching Cloudflare DO semantics). */
function fireAlarmIfDue(c: TrialCluster): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    if (c.alarmAt === null || c.nowMs < c.alarmAt) return false;

    const prevSnap = readSnapFromStore(c);
    const prevPending = new Map(prevSnap.pendingTriggers ?? []);

    const beforeNeverBeat = new Map(
      prevSnap.runners.flatMap(([k, r]) =>
        r.tag === "RUNNING" && !r.everBeat
          ? ([
              [
                k,
                {
                  day: r.day,
                  crashes: r.meta.crashes,
                  total: r.meta.totalCrashes,
                  beatAt: r.beatAt,
                },
              ],
            ] as const)
          : [],
      ),
    );

    c.alarmAt = null;
    c.publishesThisAlarm = 0;
    c.alarmsFired += 1;
    yield* getRuntime(c).alarm();
    recordTerminalProgress(c, prevPending);

    const afterByKey = new Map(c.lastSnap.runners);

    for (const [k, prev] of beforeNeverBeat) {
      if (c.nowMs - prev.beatAt <= WATCHDOG_HEARTBEAT_TIMEOUT_MS) continue;

      c.lostStartTimeoutsInduced += 1;
      const after = afterByKey.get(k);

      if (
        after &&
        (after.tag === "RUNNING" ||
          after.tag === "QUEUED_GROUP" ||
          after.tag === "COOLDOWN" ||
          after.tag === "INTERRUPTED_DEPLOY") &&
        after.day === prev.day &&
        (after.meta.crashes > prev.crashes || after.meta.totalCrashes > prev.total)
      ) {
        c.lostStartBurnedCrashViolation = `lost start on ${k} burned crashes`;
      }
    }

    return true;
  });
}

function getCluster(seed: bigint, bug?: string): TrialCluster {
  if (activeCluster !== null && activeCluster.seed === seed) return activeCluster.cluster;

  const cluster: TrialCluster = {
    sched: new EffectHostScheduler({ seed, maxOpsBeforeYield: 2 }),
    ...(bug !== undefined ? { bug } : undefined),
    doStore: new Map(),
    alarmAt: null,
    isolateGen: 0,
    runtime: null,
    lastSnap: {
      day: DAY1,
      drainUntil: null,
      activePublish: null,
      publishQueue: [],
      pendingTriggers: [],
      runners: [],
    },
    nowMs: T0,
    leaseSeq: 0,
    partSeq: 0,
    callbackFibers: new Set(),
    publishesThisAlarm: 0,
    maxPublishesPerAlarm: 0,
    callbackInlineEffects: 0,
    alarmsFired: 0,
    inFlightPublish: null,
    publishCommitInFlight: false,
    settling: false,
    autonomousConfig: [...RUNNERS],
    legacyDays: new Map(),
    r2: new Map(),
    containers: { c1: makeContainer("c1"), c2: makeContainer("c2") },
    published: [],
    committedInPostgres: new Set(),
    terminalRunIds: new Set(),
    completedManifestsEver: new Map(),
    eagleTerminalState: null,
    zombieRejectedCount: 0,
    orphanPartsCreated: 0,
    lostCallbacksInduced: 0,
    drainDeployCycles: 0,
    publishFailuresInduced: 0,
    legacyBlockedCount: 0,
    restartsInduced: 0,
    publishTimeoutRecovered: 0,
    midnightCrossings: 0,
    drainQueuedTriggers: 0,
    failedCallbacksInduced: 0,
    cooldownRefusalsInduced: 0,
    noCpCrashesInduced: 0,
    lostStartTimeoutsInduced: 0,
    midnightPendingLaunched: 0,
    liveLeaseViolation: null,
    doubleCommitViolation: null,
    lostStartBurnedCrashViolation: null,
  };

  cluster.runtime = createRuntimeFor(cluster);
  activeCluster = { seed, cluster };

  return cluster;
}

function writeGrantedR2(c: TrialCluster, grant: ScopedStorageGrant, obj: StoredObject) {
  c.r2.set(grant.key, obj);
}

function commitToPostgres(
  c: TrialCluster,
  permit: PublishPermit,
  runDay: typeof IngestionDay.Type,
) {
  if (c.committedInPostgres.has(permit.runId)) {
    c.doubleCommitViolation = `double-committed ${permit.runId}`;

    return 1;
  }

  c.committedInPostgres.add(permit.runId);
  const manifestObj = c.r2.get(permit.manifest);
  const partKeys = manifestObj?.kind === "manifest" ? [...manifestObj.parts] : [];

  c.published.push({
    runnerKey: permit.runnerKey,
    day: runDay,
    runId: permit.runId,
    manifestKey: permit.manifest,
    partKeys,
  });

  if (permit.runnerKey === "urgiis:eagle") {
    const extracted = extractTenantTerminalState(
      "eagle",
      runDay,
      permit.runId,
      SEED_MONO,
      c.eagleTerminalState,
      "tear-id",
    );

    if (extracted !== null) {
      c.eagleTerminalState = {
        packedState: packCensusState({
          version: 1,
          tenants: [
            {
              code: "eagle",
              scope: "eagle-v1",
              acceptedAt: c.nowMs,
              entries: [{ id: permit.runId }],
            },
          ],
        }),
      };
    }
  }

  return Math.max(1, partKeys.length * 100);
}

function completePublish(c: TrialCluster, permit: PublishPermit): Effect.Effect<void> {
  return Effect.gen(function* () {
    const prevSnap = readSnapFromStore(c);
    const prevPending = new Map(prevSnap.pendingTriggers ?? []);
    const cur = prevSnap.runners.find(([k]) => k === permit.runnerKey)?.[1];
    const runDay = cur && cur.tag !== "IDLE" ? cur.day : prevSnap.day;
    const accepted = commitToPostgres(c, permit, runDay);

    if (c.inFlightPublish?.runId === permit.runId) c.inFlightPublish = null;

    yield* getRuntime(c).publishResult(permit, { kind: "published", accepted });
    recordTerminalProgress(c, prevPending);
  });
}

function execCoord(c: TrialCluster, action: CoordAct): Effect.Effect<Reply> {
  return Effect.gen(function* () {
    yield* Effect.yieldNow;
    const snap = readSnapFromStore(c);
    const prevPending = new Map(snap.pendingTriggers ?? []);

    switch (action.op) {
      case "start":
      case "double_start": {
        const day = utcDayOf(c.nowMs);

        const gate = canStartAutonomousRunner(action.runnerKey, day, c.autonomousConfig, [
          ...c.legacyDays.values(),
        ]);

        if (!gate.allowed) {
          c.legacyBlockedCount += 1;

          return { ok: false, detail: gate.reason };
        }

        if (c.bug === "allow-double-start" && action.op === "double_start") {
          c.leaseSeq += 1;

          const lease = mintRunLease(action.runnerKey, day, c.nowMs, `bug-${c.leaseSeq}`, "bug");

          c.containers.c2.activeLease = lease;
          c.liveLeaseViolation = `double-started ${action.runnerKey}`;

          return { ok: true, detail: "bug_double_start" };
        }

        const wasDraining = snap.drainUntil !== null && c.nowMs < snap.drainUntil;
        const res = yield* getRuntime(c).trigger([action.runnerKey], day);
        recordTerminalProgress(c, prevPending);

        if (res.started.length > 0 && wasDraining) c.drainQueuedTriggers += 1;

        return { ok: res.started.length > 0, detail: res.started.length > 0 ? "started" : "skip" };
      }

      case "flip_autonomous_env": {
        c.autonomousConfig =
          c.autonomousConfig.length === RUNNERS.length ? ["urgiis:eagle"] : [...RUNNERS];

        return { ok: true, detail: "env_flipped" };
      }

      case "coordinator_restart": {
        c.restartsInduced += 1;
        c.isolateGen += 1;
        c.inFlightPublish = null;
        c.runtime = createRuntimeFor(c, c.isolateGen);
        yield* getRuntime(c).status();
        recordTerminalProgress(c, prevPending);

        return { ok: true, detail: "restarted" };
      }

      case "cross_midnight": {
        if (utcDayOf(c.nowMs) === DAY2) return { ok: false, detail: "already_day2" };

        c.nowMs = Math.max(c.nowMs + 60_000, Date.parse("2026-12-28T00:05:00Z"));
        yield* fireAlarmIfDue(c);
        c.midnightCrossings += 1;

        return { ok: true, detail: "crossed_midnight" };
      }

      case "legacy_start": {
        const day = utcDayOf(c.nowMs);

        const activeToday = snap.runners.flatMap(([k, r]) =>
          r.tag !== "IDLE" && r.day === day ? [k] : [],
        );

        const allowedLegacy = filterLegacyEnabledSources(
          LEGACY_ENABLED,
          c.autonomousConfig,
          activeToday,
        );

        if (!allowedLegacy.includes(action.source)) {
          c.legacyBlockedCount += 1;

          return { ok: false, detail: "blocked_by_autonomous_switch" };
        }

        c.legacyDays.set(`${action.source}:${day}`, {
          source: action.source,
          day,
          attempts: 1,
          failedAttempts: 0,
          published: false,
          validationRejected: false,
          lastStartedAt: c.nowMs,
          lastCompletedAt: null,
          lastRunId: `cf-${action.source}-${day}-legacy`,
          lastError: null,
        });

        return { ok: true, detail: "legacy_claimed" };
      }

      case "heartbeat_lost": {
        c.nowMs += WATCHDOG_HEARTBEAT_TIMEOUT_MS + 1_000;
        const fired = yield* fireAlarmIfDue(c);

        return { ok: fired, detail: fired ? "alarm_timeout" : "no_alarm_due" };
      }

      case "watchdog": {
        c.nowMs += WATCHDOG_INTERVAL_MS;
        const fired = yield* fireAlarmIfDue(c);

        return { ok: fired, detail: fired ? "alarm_tick" : "no_alarm_due" };
      }

      case "drain": {
        yield* getRuntime(c).setDrain(MAX_AUTONOMOUS_DRAIN_TTL_MS);
        recordTerminalProgress(c, prevPending);

        return { ok: true, detail: "draining" };
      }

      case "deploy": {
        c.nowMs += 5_000;

        const hadInterrupted = snap.runners.some(([, r]) => r.tag === "INTERRUPTED_DEPLOY");

        yield* getRuntime(c).clearDrain();
        recordTerminalProgress(c, prevPending);

        if (hadInterrupted) c.drainDeployCycles += 1;

        return { ok: true, detail: "deployed" };
      }

      case "publish_succeed":
      case "publish_fail": {
        if (c.inFlightPublish === null) yield* fireAlarmIfDue(c);

        const permit = c.inFlightPublish;

        if (permit === null) return { ok: false, detail: "no_active_publish" };

        c.inFlightPublish = null;

        if (action.op === "publish_fail") {
          yield* Effect.yieldNow;
          c.publishFailuresInduced += 1;

          yield* getRuntime(c).publishResult(permit, {
            kind: "held_failed",
            error: "simulated_lock_timeout",
          });

          recordTerminalProgress(c, prevPending);

          return { ok: true, detail: "publish_failed" };
        }

        c.publishCommitInFlight = true;

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.yieldNow;
            yield* completePublish(c, permit);

            return { ok: true, detail: "published" };
          }),
          Effect.sync(() => {
            c.publishCommitInFlight = false;
          }),
        );
      }

      case "publish_timeout": {
        if (c.inFlightPublish === null) yield* fireAlarmIfDue(c);

        const permit = c.inFlightPublish;

        if (permit === null) return { ok: false, detail: "no_active_publish" };

        if (action.committedBeforeTimeout) {
          const cur = snap.runners.find(([k]) => k === permit.runnerKey)?.[1];
          const runDay = cur && cur.tag !== "IDLE" ? cur.day : snap.day;
          commitToPostgres(c, permit, runDay);
        }

        c.inFlightPublish = null;
        c.nowMs += PUBLISH_TIMEOUT_MS + 1_000;
        yield* fireAlarmIfDue(c);
        c.publishTimeoutRecovered += 1;

        return { ok: true, detail: "publish_timeout_recovered" };
      }

      case "settle_to_end": {
        if (c.settling || c.publishCommitInFlight) return { ok: true, detail: "settled" };

        c.settling = true;

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            for (let i = 0; i < 120; i += 1) {
              if (c.inFlightPublish !== null) {
                const permit = c.inFlightPublish;
                c.inFlightPublish = null;
                yield* completePublish(c, permit);
                continue;
              }

              if (c.alarmAt === null) break;

              if (c.nowMs < c.alarmAt) c.nowMs = c.alarmAt;

              yield* fireAlarmIfDue(c);
            }

            return { ok: true, detail: "settled" };
          }),
          Effect.sync(() => {
            c.settling = false;
          }),
        );
      }
    }
  });
}

function execContainer(
  c: TrialCluster,
  id: ContainerId,
  action: ContainerAct,
): Effect.Effect<Reply> {
  return Effect.gen(function* () {
    const node = c.containers[id];

    if (action.op === "zombie_write_old_lease") {
      const old = node.staleLeases.at(-1);

      if (old === undefined) return { ok: false, detail: "no_stale_lease" };

      yield* Effect.yieldNow;
      c.partSeq += 1;
      const partKey = `progress/v2/${old.day}/${old.runnerKey}/parts/zombie-${c.partSeq}.json`;
      const auth = yield* getRuntime(c).authorizeR2(true, old, "PUT", partKey);

      if (!auth.ok) {
        c.zombieRejectedCount += 1;

        return { ok: false, detail: `fenced_${auth.status}` };
      }

      writeGrantedR2(c, auth.grant, {
        kind: "part",
        runId: old.runId,
        writtenWithLiveLease: false,
        parts: [],
      });

      return { ok: true, detail: "zombie_wrote" };
    }

    const lease = node.activeLease;

    if (lease === null) return { ok: false, detail: "no_active_lease" };

    const sendCb = (cb: Parameters<ReturnType<typeof createAutonomousDoRuntime>["callback"]>[1]) =>
      Effect.gen(function* () {
        const prevPending = new Map(readSnapFromStore(c).pendingTriggers ?? []);
        const fid = Fiber.getCurrent()?.id;

        if (fid !== undefined) c.callbackFibers.add(fid);

        const out = yield* getRuntime(c)
          .callback(lease, cb)
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (fid !== undefined) c.callbackFibers.delete(fid);
              }),
            ),
          );

        recordTerminalProgress(c, prevPending);

        return out;
      });

    switch (action.op) {
      case "heartbeat": {
        c.nowMs += 30_000;

        const cp =
          node.committedParts.length > 0
            ? `progress/v2/${lease.day}/${lease.runnerKey}/checkpoint.json`
            : null;

        const res = yield* sendCb({ kind: "heartbeat", prog: node.committedParts.length, cp });

        return { ok: res.ok, detail: res.ok ? "beat_ok" : (res.reason ?? "rejected") };
      }

      case "crash_prog_without_checkpoint": {
        yield* sendCb({ kind: "heartbeat", prog: node.committedParts.length + 1, cp: null });
        c.noCpCrashesInduced += 1;
        retireContainer(node);

        return { ok: true, detail: "crashed_prog_no_cp" };
      }

      case "write_part_and_checkpoint": {
        yield* Effect.yieldNow;
        c.partSeq += 1;
        const safeRun = sanitizeAutonomousSegment(lease.runId);
        const partKey = `progress/v2/${lease.day}/${lease.runnerKey}/parts/${safeRun}-p${c.partSeq}.json`;
        const partAuth = yield* getRuntime(c).authorizeR2(true, lease, "PUT", partKey);

        if (!partAuth.ok) return { ok: false, detail: `part_${partAuth.status}` };

        writeGrantedR2(c, partAuth.grant, {
          kind: "part",
          runId: lease.runId,
          writtenWithLiveLease: true,
          parts: [],
        });

        const ckKey = `progress/v2/${lease.day}/${lease.runnerKey}/checkpoint.json`;
        const ckAuth = yield* getRuntime(c).authorizeR2(true, lease, "PUT", ckKey);

        if (!ckAuth.ok) return { ok: false, detail: `ck_${ckAuth.status}` };

        const nextParts = [...node.committedParts, partKey];

        writeGrantedR2(c, ckAuth.grant, {
          kind: "checkpoint",
          runId: lease.runId,
          writtenWithLiveLease: true,
          parts: nextParts,
        });
        node.committedParts = nextParts;

        yield* sendCb({
          kind: "heartbeat",
          prog: nextParts.length,
          cp: `${ckKey}#${nextParts.length}`,
        });

        return { ok: true, detail: "part_committed" };
      }

      case "crash_between_part_and_manifest": {
        yield* Effect.yieldNow;
        c.partSeq += 1;
        const safeRun = sanitizeAutonomousSegment(lease.runId);
        const orphanKey = `progress/v2/${lease.day}/${lease.runnerKey}/parts/${safeRun}-orphan-${c.partSeq}.json`;
        const auth = yield* getRuntime(c).authorizeR2(true, lease, "PUT", orphanKey);

        if (!auth.ok) return { ok: false, detail: `orphan_${auth.status}` };

        writeGrantedR2(c, auth.grant, {
          kind: "part",
          runId: lease.runId,
          writtenWithLiveLease: true,
          parts: [],
        });
        c.orphanPartsCreated += 1;
        retireContainer(node);

        return { ok: true, detail: "crashed_after_orphan_part" };
      }

      case "container_failed": {
        const cp =
          node.committedParts.length > 0
            ? `progress/v2/${lease.day}/${lease.runnerKey}/checkpoint.json`
            : null;

        const res = yield* sendCb({ kind: "failed", error: "upstream_500", cp });

        if (res.ok) c.failedCallbacksInduced += 1;

        return { ok: res.ok, detail: res.ok ? "failed_reported" : (res.reason ?? "rejected") };
      }

      case "cooldown_refusal": {
        const cp =
          node.committedParts.length > 0
            ? `progress/v2/${lease.day}/${lease.runnerKey}/checkpoint.json`
            : null;

        const res = yield* sendCb({ kind: "cooldown", mode: "refusal", retryMs: 60_000, cp });

        if (res.ok) c.cooldownRefusalsInduced += 1;

        return { ok: res.ok, detail: res.ok ? "cooldown_reported" : (res.reason ?? "rejected") };
      }

      case "complete":
      case "complete_callback_lost": {
        yield* Effect.yieldNow;
        const safeRun = sanitizeAutonomousSegment(lease.runId);

        if (node.committedParts.length === 0) {
          c.partSeq += 1;
          const partKey = `progress/v2/${lease.day}/${lease.runnerKey}/parts/${safeRun}-p${c.partSeq}.json`;
          const partAuth = yield* getRuntime(c).authorizeR2(true, lease, "PUT", partKey);

          if (!partAuth.ok) return { ok: false, detail: `part_${partAuth.status}` };

          writeGrantedR2(c, partAuth.grant, {
            kind: "part",
            runId: lease.runId,
            writtenWithLiveLease: true,
            parts: [],
          });
          node.committedParts = [partKey];
        }

        const manifestKey = `progress/v2/${lease.day}/${lease.runnerKey}/complete-${safeRun}.json`;
        const mAuth = yield* getRuntime(c).authorizeR2(true, lease, "PUT", manifestKey);

        if (!mAuth.ok) return { ok: false, detail: `manifest_${mAuth.status}` };

        writeGrantedR2(c, mAuth.grant, {
          kind: "manifest",
          runId: lease.runId,
          writtenWithLiveLease: true,
          parts: [...node.committedParts],
        });
        c.completedManifestsEver.set(`${lease.runnerKey}:${lease.day}`, {
          runnerKey: lease.runnerKey,
          day: lease.day,
          runId: lease.runId,
          key: manifestKey,
        });

        if (action.op === "complete_callback_lost") {
          c.lostCallbacksInduced += 1;
          retireContainer(node);

          return { ok: true, detail: "callback_lost" };
        }

        const res = yield* sendCb({ kind: "complete", manifest: manifestKey });

        return { ok: res.ok, detail: res.ok ? "completed" : (res.reason ?? "rejected") };
      }

      case "flush_drain": {
        if (!node.drainRequested) return { ok: false, detail: "not_draining" };

        const cp =
          node.committedParts.length > 0
            ? `progress/v2/${lease.day}/${lease.runnerKey}/checkpoint.json`
            : null;

        const res = yield* sendCb({ kind: "interrupted_deploy", cp });

        return { ok: res.ok, detail: res.ok ? "drained" : (res.reason ?? "rejected") };
      }
    }
  });
}

const coordinatorHost = host<TrialCluster, CoordAct, Reply, CoordSnap>({
  open(ctx) {
    return getCluster(ctx.seed, ctx.bug);
  },
  scheduler: (c) => c.sched,
  close(c) {
    c.sched.teardown();

    if (activeCluster?.cluster === c) activeCluster = null;
  },
  act: (c, a) => c.sched.run(execCoord(c, a), { label: `coord:${a.op}` }),
  round: (c, actions) =>
    Promise.all(actions.map((a) => c.sched.run(execCoord(c, a), { label: `coord:${a.op}` }))),
  observe(c): CoordSnap {
    const st = readSnapFromStore(c);
    c.lastSnap = st;

    const runnerTags: Array<
      readonly [
        AutonomousRunnerKey,
        { readonly tag: string; readonly day: typeof IngestionDay.Type | null },
      ]
    > = [];

    const autonomousClaimedByDay: Array<readonly [AutonomousRunnerKey, typeof IngestionDay.Type]> =
      [];

    for (const [k, r] of st.runners) {
      runnerTags.push([k, { tag: r.tag, day: r.tag === "IDLE" ? null : r.day }]);

      if (r.tag !== "IDLE") autonomousClaimedByDay.push([k, r.day]);
    }

    const r2PartMeta: Array<
      readonly [string, { readonly runId: string; readonly writtenWithLiveLease: boolean }]
    > = [];

    for (const [k, v] of c.r2) {
      if (v.kind === "part") {
        r2PartMeta.push([k, { runId: v.runId, writtenWithLiveLease: v.writtenWithLiveLease }]);
      }
    }

    let eagleBridgeValid =
      tenantOfRunnerKey("urgiis:eagle") === "eagle" &&
      tenantTerminalCursorKey("eagle") === "terminal-cursor/v1/urgiis:eagle.json";

    if (c.eagleTerminalState !== null) {
      const merged = mergeTenantsIntoMonolithicState(
        st.day,
        "rollback-check",
        SEED_MONO,
        new Map([["eagle", c.eagleTerminalState]]),
        "tear-merge",
      );

      eagleBridgeValid =
        eagleBridgeValid &&
        merged !== null &&
        merged.mergedTenants.includes("eagle") &&
        merged.mergedTenants.includes("fitz") &&
        merged.updatedFromPerTenant.includes("eagle");
    }

    const legacyOwnedByDay: Array<readonly [IngestionSource, typeof IngestionDay.Type]> = [];

    for (const row of c.legacyDays.values()) legacyOwnedByDay.push([row.source, row.day]);

    return {
      day: st.day,
      nowMs: c.nowMs,
      draining: st.drainUntil !== null && c.nowMs < st.drainUntil,
      runnerTags,
      activePublishKey: st.activePublish?.runnerKey ?? null,
      pendingTriggerCount: (st.pendingTriggers ?? []).length,
      terminalRunIds: [...c.terminalRunIds],
      published: [...c.published],
      legacyOwnedByDay,
      autonomousClaimedByDay,
      r2PartMeta,
      completedManifestsEver: [...c.completedManifestsEver.entries()],
      eagleBridgeValid,
      zombieRejectedCount: c.zombieRejectedCount,
      orphanPartsCreated: c.orphanPartsCreated,
      lostCallbacksInduced: c.lostCallbacksInduced,
      drainDeployCycles: c.drainDeployCycles,
      publishFailuresInduced: c.publishFailuresInduced,
      legacyBlockedCount: c.legacyBlockedCount,
      restartsInduced: c.restartsInduced,
      publishTimeoutRecovered: c.publishTimeoutRecovered,
      midnightCrossings: c.midnightCrossings,
      drainQueuedTriggers: c.drainQueuedTriggers,
      failedCallbacksInduced: c.failedCallbacksInduced,
      cooldownRefusalsInduced: c.cooldownRefusalsInduced,
      noCpCrashesInduced: c.noCpCrashesInduced,
      lostStartTimeoutsInduced: c.lostStartTimeoutsInduced,
      midnightPendingLaunched: c.midnightPendingLaunched,
      maxPublishesPerAlarm: c.maxPublishesPerAlarm,
      callbackInlineEffects: c.callbackInlineEffects,
      alarmsFired: c.alarmsFired,
      liveLeaseViolation: c.liveLeaseViolation,
      doubleCommitViolation: c.doubleCommitViolation,
      lostStartBurnedCrashViolation: c.lostStartBurnedCrashViolation,
    };
  },
});

function makeContainerHost(id: ContainerId) {
  return host<TrialCluster, ContainerAct, Reply, ContainerSnap>({
    open(ctx) {
      return getCluster(ctx.seed, ctx.bug);
    },
    act: (c, a) => c.sched.run(execContainer(c, id, a), { label: `${id}:${a.op}` }),
    round: (c, actions) =>
      Promise.all(
        actions.map((a) => c.sched.run(execContainer(c, id, a), { label: `${id}:${a.op}` })),
      ),
    observe(c): ContainerSnap {
      const node = c.containers[id];

      return {
        id,
        activeRunId: node.activeLease?.runId ?? null,
        activeRunnerKey: node.activeLease?.runnerKey ?? null,
        staleLeaseCount: node.staleLeases.length,
        drainRequested: node.drainRequested,
      };
    },
  });
}

const c1Host = makeContainerHost("c1");
const c2Host = makeContainerHost("c2");

export default test<
  Act,
  ModelState,
  { coordinator: typeof coordinatorHost; c1: typeof c1Host; c2: typeof c2Host }
>({
  id: "autonomous-coordinator-protocol",
  bug: "allow-double-start",
  maxSteps: 18,
  concurrency: 2,
  hosts: { coordinator: coordinatorHost, c1: c1Host, c2: c2Host },
  cover: {
    published: 10,
    "zombie-rejected": 5,
    "lost-complete-recovered": 5,
    "drain-deploy-resumed": 5,
    "publish-retry-recovered": 5,
    "orphan-part-excluded": 5,
    "legacy-mutual-exclusion": 5,
    "coordinator-restarted": 5,
    "publish-timeout-recovered": 5,
    "midnight-crossed": 5,
    "failed-callback-handled": 5,
    "cooldown-refusal-handled": 5,
    "lost-start-preserved-crashes": 5,
    "midnight-pending-launched": 3,
  },
  state: () => ({ settled: false }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.coordinator;
    const c1 = w.snapshots.c1;
    const c2 = w.snapshots.c2;
    const tagByKey = new Map(snap.runnerTags);

    if (w.step >= 17) {
      return [choice<Act>({ target: "coordinator", action: { op: "settle_to_end" } }, 10)];
    }

    const out: Choice<Act>[] = [
      choice<Act>({ target: "coordinator", action: { op: "start", runnerKey: "aero" } }, 5),
      choice<Act>({ target: "coordinator", action: { op: "start", runnerKey: "urgiis:eagle" } }, 5),
      choice<Act>({ target: "coordinator", action: { op: "legacy_start", source: "urgiis" } }, 3),
      choice<Act>({ target: "coordinator", action: { op: "legacy_start", source: "aero" } }, 2),
      choice<Act>({ target: "coordinator", action: { op: "flip_autonomous_env" } }, 2),
      choice<Act>({ target: "coordinator", action: { op: "coordinator_restart" } }, 3),
      choice<Act>({ target: "coordinator", action: { op: "watchdog" } }, 2),
    ];

    if (snap.day === DAY1) {
      out.push(choice<Act>({ target: "coordinator", action: { op: "cross_midnight" } }, 2));
    }

    for (const key of RUNNERS) {
      if (tagByKey.get(key)?.tag === "RUNNING") {
        out.push(
          choice<Act>({ target: "coordinator", action: { op: "double_start", runnerKey: key } }, 3),
        );
      }
    }

    for (const node of [c1, c2]) {
      if (node.activeRunId !== null) {
        out.push(choice<Act>({ target: node.id, action: { op: "write_part_and_checkpoint" } }, 6));
        out.push(choice<Act>({ target: node.id, action: { op: "heartbeat" } }, 2));
        out.push(
          choice<Act>({ target: node.id, action: { op: "crash_between_part_and_manifest" } }, 5),
        );
        out.push(
          choice<Act>({ target: node.id, action: { op: "crash_prog_without_checkpoint" } }, 3),
        );
        out.push(choice<Act>({ target: node.id, action: { op: "container_failed" } }, 3));
        out.push(choice<Act>({ target: node.id, action: { op: "cooldown_refusal" } }, 3));
        out.push(choice<Act>({ target: node.id, action: { op: "complete" } }, 6));
        out.push(choice<Act>({ target: node.id, action: { op: "complete_callback_lost" } }, 5));

        if (node.drainRequested) {
          out.push(choice<Act>({ target: node.id, action: { op: "flush_drain" } }, 8));
        }
      }

      if (node.staleLeaseCount > 0) {
        out.push(choice<Act>({ target: node.id, action: { op: "zombie_write_old_lease" } }, 6));
      }
    }

    if (c1.activeRunId !== null || c2.activeRunId !== null) {
      out.push(choice<Act>({ target: "coordinator", action: { op: "heartbeat_lost" } }, 4));

      if (!snap.draining) {
        out.push(choice<Act>({ target: "coordinator", action: { op: "drain" } }, 4));
      }
    }

    if (snap.draining) {
      out.push(choice<Act>({ target: "coordinator", action: { op: "deploy" } }, 7));
    }

    if (snap.activePublishKey !== null) {
      out.push(choice<Act>({ target: "coordinator", action: { op: "publish_succeed" } }, 8));
      out.push(choice<Act>({ target: "coordinator", action: { op: "publish_fail" } }, 4));
      out.push(
        choice<Act>(
          {
            target: "coordinator",
            action: { op: "publish_timeout", committedBeforeTimeout: true },
          },
          3,
        ),
      );
      out.push(
        choice<Act>(
          {
            target: "coordinator",
            action: { op: "publish_timeout", committedBeforeTimeout: false },
          },
          3,
        ),
      );
    }

    return out;
  },
  act(w, a) {
    if (a.target === "coordinator") {
      if (a.action.op === "settle_to_end") w.state.settled = true;

      w.hosts.coordinator.send(a.action);
    } else if (a.target === "c1") {
      w.hosts.c1.send(a.action);
    } else {
      w.hosts.c2.send(a.action);
    }
  },
  check(w) {
    const snap = w.snapshots.coordinator;
    const c1 = w.snapshots.c1;
    const c2 = w.snapshots.c2;
    const tagByKey = new Map(snap.runnerTags);
    const partMeta = new Map(snap.r2PartMeta);
    const runnerMap = new Map(w.apps.coordinator.lastSnap.runners);

    // Runtime invariants: decoupled callbacks and strictly <= 1 publish per alarm invocation.
    assert(
      snap.callbackInlineEffects === 0,
      "decoupled-callbacks",
      `callback dispatched ${snap.callbackInlineEffects} inline effect(s)`,
    );
    assert(
      snap.maxPublishesPerAlarm <= 1,
      "one-publish-per-alarm",
      `single alarm dispatched ${snap.maxPublishesPerAlarm} publishes`,
    );

    // Invariant 1: One live lease per source and day.
    assert(
      snap.liveLeaseViolation === null,
      "one-live-lease-per-source-day",
      snap.liveLeaseViolation ?? "",
    );

    if (c1.activeRunnerKey !== null && c2.activeRunnerKey !== null) {
      assert(
        c1.activeRunnerKey !== c2.activeRunnerKey,
        "one-live-lease-per-source-day",
        `both c1 and c2 hold active leases for ${c1.activeRunnerKey}`,
      );
    }

    // Invariant 2: Never both old and new path on the same day.
    const legacyDaySet = new Set(snap.legacyOwnedByDay.map(([s, d]) => `${s}:${d}`));

    for (const [runnerKey, day] of snap.autonomousClaimedByDay) {
      const source = sourceOfRunnerKey(runnerKey);
      assert(
        !legacyDaySet.has(`${source}:${day}`),
        "never-both-old-and-new-path",
        `source ${source} ran on both legacy and autonomous (${runnerKey}) on ${day}`,
      );
    }

    // Invariant 3: No part from a dead lease or orphan crash ends up in a publish; no double commit.
    assert(
      snap.doubleCommitViolation === null,
      "no-double-commit-after-publish-timeout",
      snap.doubleCommitViolation ?? "",
    );
    assert(
      snap.lostStartBurnedCrashViolation === null,
      "lost-start-does-not-burn-crashes",
      snap.lostStartBurnedCrashViolation ?? "",
    );

    for (const pub of snap.published) {
      for (const partKey of pub.partKeys) {
        const meta = partMeta.get(partKey);
        assert(
          meta !== undefined && meta.writtenWithLiveLease && !partKey.includes("-orphan-"),
          "no-dead-lease-part-in-publish",
          `published part ${partKey} for ${pub.runnerKey} came from dead lease or orphan crash`,
        );
      }
    }

    // Invariant 4: No finished crawl lost (even across restarts and UTC midnight).
    const terminalSet = new Set(snap.terminalRunIds);

    for (const [, finished] of snap.completedManifestsEver) {
      const entry = tagByKey.get(finished.runnerKey);

      const alreadySettled =
        terminalSet.has(finished.runId) || snap.published.some((p) => p.runId === finished.runId);

      if (!alreadySettled) {
        assert(
          entry !== undefined && entry.tag !== "IDLE" && entry.day === finished.day,
          "no-finished-crawl-lost",
          `finished crawl ${finished.runnerKey} (${finished.runId}) lost (${String(entry?.tag)})`,
        );
      }

      if (w.state.settled && !alreadySettled) {
        assert(
          entry !== undefined &&
            (entry.tag === "PUBLISHED" || entry.tag === "HELD_FAILED" || entry.tag === "REJECTED"),
          "no-finished-crawl-lost",
          `finished crawl ${finished.runnerKey} (${finished.runId}) did not settle (${String(entry?.tag)})`,
        );
      }
    }

    // Invariant 5: Everything ends (after settle_to_end, every runner is terminal or cleanly idle and caps hold).
    if (w.state.settled) {
      for (const [runnerKey, info] of snap.runnerTags) {
        assert(
          info.tag === "IDLE" ||
            info.tag === "PUBLISHED" ||
            info.tag === "HELD_FAILED" ||
            info.tag === "REJECTED",
          "everything-ends",
          `runner ${runnerKey} stuck in non-terminal state ${info.tag}`,
        );
      }

      assert(
        snap.activePublishKey === null,
        "everything-ends",
        `activePublish still held by ${String(snap.activePublishKey)} after settle`,
      );
      assert(
        snap.pendingTriggerCount === 0,
        "everything-ends",
        `${snap.pendingTriggerCount} pending midnight trigger(s) remained after settle`,
      );
    }

    for (const runner of runnerMap.values()) {
      if (
        runner.tag === "RUNNING" ||
        runner.tag === "QUEUED_GROUP" ||
        runner.tag === "COOLDOWN" ||
        runner.tag === "INTERRUPTED_DEPLOY"
      ) {
        assert(
          runner.meta.crashes <= MAX_ZERO_PROGRESS_CRASH_RESTARTS,
          "everything-ends",
          `consecutive crashes ${runner.meta.crashes} exceeded cap`,
        );
        assert(
          runner.meta.totalCrashes <= MAX_TOTAL_CRASH_RESTARTS_PER_DAY,
          "everything-ends",
          `total crashes ${runner.meta.totalCrashes} exceeded cap`,
        );
        assert(
          runner.meta.launchTimeouts <= MAX_LAUNCH_TIMEOUTS_PER_DAY,
          "everything-ends",
          `launchTimeouts ${runner.meta.launchTimeouts} exceeded cap`,
        );
        assert(
          runner.meta.cooldowns <= MAX_COOLDOWNS_PER_DAY,
          "everything-ends",
          `cooldowns ${runner.meta.cooldowns} exceeded cap`,
        );
        assert(
          runner.meta.fails < MAX_FAILURE_ATTEMPTS,
          "everything-ends",
          `fails ${runner.meta.fails} reached cap without moving to HELD_FAILED`,
        );
      }

      if (runner.tag === "PUBLISH_QUEUED" || runner.tag === "PUBLISHING") {
        assert(
          runner.tries <= MAX_PUBLISH_ATTEMPTS,
          "everything-ends",
          `publish attempts ${runner.tries} exceeded cap`,
        );
      }
    }

    const urgRollup = projectSourceDayRollup(
      "urgiis",
      ["urgiis:eagle", "urgiis:fitz"],
      runnerMap,
      snap.day,
    );

    assert(
      !urgRollup.published,
      "urgiis-rollup-requires-all-tenants",
      "partial urgiis rollup must not report published",
    );
    assert(
      snap.eagleBridgeValid,
      "urgiis-terminal-bridge-valid",
      "URGIIS terminal bridge failed round-trip check",
    );

    if (snap.published.length > 0) w.collect("published");

    if (snap.zombieRejectedCount > 0) w.collect("zombie-rejected");

    if (snap.lostCallbacksInduced > 0 && snap.published.length > 0)
      w.collect("lost-complete-recovered");

    if (snap.drainDeployCycles > 0) w.collect("drain-deploy-resumed");

    if (snap.publishFailuresInduced > 0 && snap.published.length > 0)
      w.collect("publish-retry-recovered");

    if (snap.orphanPartsCreated > 0 && snap.published.length > 0) w.collect("orphan-part-excluded");

    if (snap.legacyBlockedCount > 0) w.collect("legacy-mutual-exclusion");

    if (snap.restartsInduced > 0) w.collect("coordinator-restarted");

    if (snap.publishTimeoutRecovered > 0) w.collect("publish-timeout-recovered");

    if (snap.midnightCrossings > 0) w.collect("midnight-crossed");

    if (snap.failedCallbacksInduced > 0) w.collect("failed-callback-handled");

    if (snap.cooldownRefusalsInduced > 0) w.collect("cooldown-refusal-handled");

    if (snap.lostStartTimeoutsInduced > 0) w.collect("lost-start-preserved-crashes");

    if (snap.midnightPendingLaunched > 0) w.collect("midnight-pending-launched");
  },
});
