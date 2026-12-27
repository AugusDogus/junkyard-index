import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { EffectHostScheduler } from "@anomaly/tear/host/effect";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema, Semaphore } from "effect";
import {
  canStartAutonomousRunner,
  createCoordinator,
  FAILURE_RETRY_DELAY_MS,
  filterLegacyEnabledSources,
  MAX_AUTONOMOUS_DRAIN_TTL_MS,
  MAX_COOLDOWNS_PER_DAY,
  MAX_FAILURE_ATTEMPTS,
  MAX_PUBLISH_ATTEMPTS,
  MAX_TOTAL_CRASH_RESTARTS_PER_DAY,
  MAX_ZERO_PROGRESS_CRASH_RESTARTS,
  mintRunLease,
  projectSourceDayRollup,
  PUBLISH_TIMEOUT_MS,
  sanitizeAutonomousSegment,
  sourceOfRunnerKey,
  tenantOfRunnerKey,
  verifyActiveLease,
  WATCHDOG_HEARTBEAT_TIMEOUT_MS,
  WATCHDOG_INTERVAL_MS,
  type ActiveRunLease,
  type AutonomousRunnerKey,
  type CoordinatorEffect,
  type CoordinatorSnapshot,
  type LiveLease,
  type PublishPermit,
  type ScopedStorageGrant,
} from "./autonomous-coordinator.ts";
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
  readonly doLock: Semaphore.Semaphore;
  readonly bug?: string;
  coord: ReturnType<typeof createCoordinator>;
  persistedSnapshot: CoordinatorSnapshot;
  nowMs: number;
  leaseSeq: number;
  partSeq: number;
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
  liveLeaseViolation: string | null;
  doubleCommitViolation: string | null;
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
  readonly liveLeaseViolation: string | null;
  readonly doubleCommitViolation: string | null;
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

function makeLeaseFactory(c: { leaseSeq: number }) {
  return (k: AutonomousRunnerKey, d: typeof IngestionDay.Type, ms: number) => {
    c.leaseSeq += 1;

    return mintRunLease(
      k,
      d,
      ms,
      `s${c.leaseSeq}`,
      `tok-${c.leaseSeq}-${sanitizeAutonomousSegment(k)}`,
    );
  };
}

function getCluster(seed: bigint, bug?: string): TrialCluster {
  if (activeCluster !== null && activeCluster.seed === seed) return activeCluster.cluster;

  const counter = { leaseSeq: 0 };
  const coord = createCoordinator(DAY1, makeLeaseFactory(counter));

  const cluster: TrialCluster = {
    sched: new EffectHostScheduler({ seed, maxOpsBeforeYield: 2 }),
    doLock: Semaphore.makeUnsafe(1),
    ...(bug !== undefined ? { bug } : undefined),
    coord,
    persistedSnapshot: coord.snapshot(),
    nowMs: T0,
    get leaseSeq() {
      return counter.leaseSeq;
    },
    set leaseSeq(v: number) {
      counter.leaseSeq = v;
    },
    partSeq: 0,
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
    liveLeaseViolation: null,
    doubleCommitViolation: null,
  };

  activeCluster = { seed, cluster };

  return cluster;
}

/** Persist DO storage snapshot BEFORE applying external side effects (Condition 1). */
function persistThenApply(c: TrialCluster, effects: readonly CoordinatorEffect[]) {
  for (const [, r] of c.coord.runners) {
    if (r.tag === "PUBLISHED") c.terminalRunIds.add(r.runId);
  }

  for (const [, finished] of c.completedManifestsEver) {
    const r = c.coord.runners.get(finished.runnerKey);

    if (
      r !== undefined &&
      r.tag !== "IDLE" &&
      r.day === finished.day &&
      (r.tag === "PUBLISHED" || r.tag === "HELD_FAILED" || r.tag === "REJECTED")
    ) {
      c.terminalRunIds.add(finished.runId);
    }
  }

  c.persistedSnapshot = structuredClone(c.coord.snapshot());
  applyEffects(c, effects);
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

function applyEffects(c: TrialCluster, effects: readonly CoordinatorEffect[]) {
  for (const eff of effects) {
    if (eff.tag === "DestroyContainer") {
      for (const node of [c.containers.c1, c.containers.c2]) {
        if (node.activeLease?.runId === eff.runId) retireContainer(node);
      }
    } else if (eff.tag === "RequestCheckpointAndStop") {
      for (const node of [c.containers.c1, c.containers.c2]) {
        if (node.activeLease?.runId === eff.runId) node.drainRequested = true;
      }
    } else if (eff.tag === "StartContainer") {
      const target = pickContainer(c, eff.lease.runnerKey);

      if (target.activeLease !== null) retireContainer(target);

      target.activeLease = eff.lease;
      target.drainRequested = false;
      target.committedParts = readCommittedParts(c, eff.lease.day, eff.lease.runnerKey);
    }
  }
}

function writeGrantedR2(c: TrialCluster, grant: ScopedStorageGrant, obj: StoredObject) {
  c.r2.set(grant.key, obj);
}

function scanCompletedManifests(c: TrialCluster) {
  const found = new Map<
    AutonomousRunnerKey,
    { readonly runId: string; readonly manifest: string }
  >();

  for (const [key, runner] of c.coord.runners) {
    if (runner.tag !== "RUNNING") continue;

    const safeRun = sanitizeAutonomousSegment(runner.lease.runId);
    const manifestKey = `progress/v2/${runner.lease.day}/${key}/complete-${safeRun}.json`;

    if (c.r2.get(manifestKey)?.kind === "manifest") {
      found.set(key, { runId: runner.lease.runId, manifest: manifestKey });
    }
  }

  return found;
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

function completePublish(c: TrialCluster, permit: PublishPermit) {
  const cur = c.coord.runners.get(permit.runnerKey);
  const runDay = cur && cur.tag !== "IDLE" ? cur.day : c.coord.day;
  const accepted = commitToPostgres(c, permit, runDay);

  const res = c.coord.publishResult(permit, { kind: "published", accepted }, c.nowMs);

  if (res.ok) persistThenApply(c, res.effects);
}

function execCoord(c: TrialCluster, action: CoordAct): Effect.Effect<Reply> {
  return c.doLock.withPermits(1)(
    Effect.gen(function* () {
      yield* Effect.yieldNow;

      switch (action.op) {
        case "start":
        case "double_start": {
          const gate = canStartAutonomousRunner(action.runnerKey, c.coord.day, c.autonomousConfig, [
            ...c.legacyDays.values(),
          ]);

          if (!gate.allowed) {
            c.legacyBlockedCount += 1;

            return { ok: false, detail: gate.reason };
          }

          if (c.bug === "allow-double-start" && action.op === "double_start") {
            c.leaseSeq += 1;

            const lease = mintRunLease(
              action.runnerKey,
              c.coord.day,
              c.nowMs,
              `bug-${c.leaseSeq}`,
              "bug",
            );

            c.containers.c2.activeLease = lease;
            c.liveLeaseViolation = `double-started ${action.runnerKey}`;

            return { ok: true, detail: "bug_double_start" };
          }

          const wasDraining =
            c.coord.state().drainUntil !== null && c.nowMs < (c.coord.state().drainUntil ?? 0);

          const res = c.coord.trigger(action.runnerKey, c.nowMs, c.coord.day);
          persistThenApply(c, res.effects);

          if (res.ok && wasDraining) c.drainQueuedTriggers += 1;

          return { ok: res.ok, detail: res.ok ? "started" : res.skipped };
        }

        case "flip_autonomous_env": {
          c.autonomousConfig =
            c.autonomousConfig.length === RUNNERS.length ? ["urgiis:eagle"] : [...RUNNERS];

          return { ok: true, detail: "env_flipped" };
        }

        case "coordinator_restart": {
          c.restartsInduced += 1;

          const snapCopy = structuredClone(c.persistedSnapshot);
          c.coord = createCoordinator(snapCopy.day, makeLeaseFactory(c), snapCopy);
          const rec = c.coord.recoverAfterRestart(c.nowMs, c.committedInPostgres);
          persistThenApply(c, rec.effects);

          return { ok: true, detail: "restarted" };
        }

        case "cross_midnight": {
          if (c.coord.day === DAY2) return { ok: false, detail: "already_day2" };

          c.nowMs = Math.max(c.nowMs + 60_000, Date.parse("2026-12-28T00:05:00Z"));
          c.coord.advanceDay(DAY2);
          persistThenApply(c, []);
          c.midnightCrossings += 1;

          return { ok: true, detail: "crossed_midnight" };
        }

        case "legacy_start": {
          const activeToday: AutonomousRunnerKey[] = [];

          for (const [k, r] of c.coord.runners) {
            if (r.tag !== "IDLE" && r.day === c.coord.day) activeToday.push(k);
          }

          const allowedLegacy = filterLegacyEnabledSources(
            LEGACY_ENABLED,
            c.autonomousConfig,
            activeToday,
          );

          if (!allowedLegacy.includes(action.source)) {
            c.legacyBlockedCount += 1;

            return { ok: false, detail: "blocked_by_autonomous_switch" };
          }

          c.legacyDays.set(`${action.source}:${c.coord.day}`, {
            source: action.source,
            day: c.coord.day,
            attempts: 1,
            failedAttempts: 0,
            published: false,
            validationRejected: false,
            lastStartedAt: c.nowMs,
            lastCompletedAt: null,
            lastRunId: `cf-${action.source}-${c.coord.day}-legacy`,
            lastError: null,
          });

          return { ok: true, detail: "legacy_claimed" };
        }

        case "heartbeat_lost": {
          c.nowMs += WATCHDOG_HEARTBEAT_TIMEOUT_MS + 1_000;

          const res = c.coord.watchdogTick(
            c.nowMs,
            scanCompletedManifests(c),
            c.committedInPostgres,
          );

          persistThenApply(c, res.effects);

          return { ok: true, detail: "watchdog_timeout" };
        }

        case "watchdog": {
          c.nowMs += WATCHDOG_INTERVAL_MS;

          const res = c.coord.watchdogTick(
            c.nowMs,
            scanCompletedManifests(c),
            c.committedInPostgres,
          );

          persistThenApply(c, res.effects);

          return { ok: true, detail: "watchdog_tick" };
        }

        case "drain": {
          const res = c.coord.setDrain(c.nowMs, MAX_AUTONOMOUS_DRAIN_TTL_MS);
          persistThenApply(c, res.effects);

          return { ok: true, detail: "draining" };
        }

        case "deploy": {
          c.nowMs += 5_000;

          const hadInterrupted = [...c.coord.runners.values()].some(
            (r) => r.tag === "INTERRUPTED_DEPLOY",
          );

          const res = c.coord.setDrain(c.nowMs, null);
          persistThenApply(c, res.effects);

          if (hadInterrupted) c.drainDeployCycles += 1;

          return { ok: true, detail: "deployed" };
        }

        case "publish_succeed":
        case "publish_fail": {
          const permit = c.coord.state().activePublish;

          if (permit === null) return { ok: false, detail: "no_active_publish" };

          yield* Effect.yieldNow;

          if (action.op === "publish_fail") {
            c.publishFailuresInduced += 1;

            const res = c.coord.publishResult(
              permit,
              { kind: "held_failed", error: "simulated_lock_timeout" },
              c.nowMs,
            );

            if (res.ok) persistThenApply(c, res.effects);

            return { ok: true, detail: "publish_failed" };
          }

          completePublish(c, permit);

          return { ok: true, detail: "published" };
        }

        case "publish_timeout": {
          const permit = c.coord.state().activePublish;

          if (permit === null) return { ok: false, detail: "no_active_publish" };

          if (action.committedBeforeTimeout) {
            const cur = c.coord.runners.get(permit.runnerKey);
            const runDay = cur && cur.tag !== "IDLE" ? cur.day : c.coord.day;
            commitToPostgres(c, permit, runDay);
          }

          c.nowMs += PUBLISH_TIMEOUT_MS + 1_000;

          const res = c.coord.watchdogTick(
            c.nowMs,
            scanCompletedManifests(c),
            c.committedInPostgres,
          );

          persistThenApply(c, res.effects);
          c.publishTimeoutRecovered += 1;

          return { ok: true, detail: "publish_timeout_recovered" };
        }

        case "settle_to_end": {
          for (let i = 0; i < 24; i += 1) {
            c.nowMs += Math.max(FAILURE_RETRY_DELAY_MS, PUBLISH_TIMEOUT_MS) + 1_000;

            const tick = c.coord.watchdogTick(
              c.nowMs,
              scanCompletedManifests(c),
              c.committedInPostgres,
            );

            persistThenApply(c, tick.effects);

            let permit = c.coord.state().activePublish;

            while (permit !== null) {
              completePublish(c, permit);
              permit = c.coord.state().activePublish;
            }
          }

          return { ok: true, detail: "settled" };
        }
      }
    }),
  );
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
      const auth = c.coord.authorizeR2(true, old, "PUT", partKey);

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

    const checkLive = (l: LiveLease) => l.runId === lease.runId;
    const verified = verifyActiveLease(c.coord.runners, lease);

    if (verified.ok && !checkLive(verified.liveLease)) {
      return { ok: false, detail: "lease_mismatch" };
    }

    switch (action.op) {
      case "heartbeat": {
        c.nowMs += 30_000;

        const cp =
          node.committedParts.length > 0
            ? `progress/v2/${lease.day}/${lease.runnerKey}/checkpoint.json`
            : null;

        const res = yield* c.doLock.withPermits(1)(
          Effect.sync(() => {
            const out = c.coord.handleCallback(
              lease,
              { kind: "heartbeat", prog: node.committedParts.length, cp },
              c.nowMs,
            );

            if (out.ok) persistThenApply(c, out.effects);

            return out;
          }),
        );

        return { ok: res.ok, detail: res.ok ? "beat_ok" : res.reason };
      }

      case "crash_prog_without_checkpoint": {
        // Send heartbeat with prog > 0 but NO new checkpoint, then crash (Condition 4).
        yield* c.doLock.withPermits(1)(
          Effect.sync(() => {
            const out = c.coord.handleCallback(
              lease,
              { kind: "heartbeat", prog: node.committedParts.length + 1, cp: null },
              c.nowMs,
            );

            if (out.ok) persistThenApply(c, out.effects);
          }),
        );
        c.noCpCrashesInduced += 1;
        retireContainer(node);

        return { ok: true, detail: "crashed_prog_no_cp" };
      }

      case "write_part_and_checkpoint": {
        yield* Effect.yieldNow;
        c.partSeq += 1;
        const safeRun = sanitizeAutonomousSegment(lease.runId);
        const partKey = `progress/v2/${lease.day}/${lease.runnerKey}/parts/${safeRun}-p${c.partSeq}.json`;
        const partAuth = c.coord.authorizeR2(true, lease, "PUT", partKey);

        if (!partAuth.ok) return { ok: false, detail: `part_${partAuth.status}` };

        writeGrantedR2(c, partAuth.grant, {
          kind: "part",
          runId: lease.runId,
          writtenWithLiveLease: true,
          parts: [],
        });

        const ckKey = `progress/v2/${lease.day}/${lease.runnerKey}/checkpoint.json`;
        const ckAuth = c.coord.authorizeR2(true, lease, "PUT", ckKey);

        if (!ckAuth.ok) return { ok: false, detail: `ck_${ckAuth.status}` };

        const nextParts = [...node.committedParts, partKey];
        writeGrantedR2(c, ckAuth.grant, {
          kind: "checkpoint",
          runId: lease.runId,
          writtenWithLiveLease: true,
          parts: nextParts,
        });
        node.committedParts = nextParts;

        yield* c.doLock.withPermits(1)(
          Effect.sync(() => {
            const out = c.coord.handleCallback(
              lease,
              { kind: "heartbeat", prog: nextParts.length, cp: `${ckKey}#${nextParts.length}` },
              c.nowMs,
            );

            if (out.ok) persistThenApply(c, out.effects);
          }),
        );

        return { ok: true, detail: "part_committed" };
      }

      case "crash_between_part_and_manifest": {
        yield* Effect.yieldNow;
        c.partSeq += 1;
        const safeRun = sanitizeAutonomousSegment(lease.runId);
        const orphanKey = `progress/v2/${lease.day}/${lease.runnerKey}/parts/${safeRun}-orphan-${c.partSeq}.json`;
        const auth = c.coord.authorizeR2(true, lease, "PUT", orphanKey);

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

        const res = yield* c.doLock.withPermits(1)(
          Effect.sync(() => {
            const out = c.coord.handleCallback(
              lease,
              { kind: "failed", error: "upstream_500", cp },
              c.nowMs,
            );

            if (out.ok) persistThenApply(c, out.effects);

            return out;
          }),
        );

        if (res.ok) c.failedCallbacksInduced += 1;

        return { ok: res.ok, detail: res.ok ? "failed_reported" : res.reason };
      }

      case "cooldown_refusal": {
        const cp =
          node.committedParts.length > 0
            ? `progress/v2/${lease.day}/${lease.runnerKey}/checkpoint.json`
            : null;

        const res = yield* c.doLock.withPermits(1)(
          Effect.sync(() => {
            const out = c.coord.handleCallback(
              lease,
              { kind: "cooldown", mode: "refusal", retryMs: 60_000, cp },
              c.nowMs,
            );

            if (out.ok) persistThenApply(c, out.effects);

            return out;
          }),
        );

        if (res.ok) c.cooldownRefusalsInduced += 1;

        return { ok: res.ok, detail: res.ok ? "cooldown_reported" : res.reason };
      }

      case "complete":
      case "complete_callback_lost": {
        yield* Effect.yieldNow;
        const safeRun = sanitizeAutonomousSegment(lease.runId);

        if (node.committedParts.length === 0) {
          c.partSeq += 1;
          const partKey = `progress/v2/${lease.day}/${lease.runnerKey}/parts/${safeRun}-p${c.partSeq}.json`;
          const partAuth = c.coord.authorizeR2(true, lease, "PUT", partKey);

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
        const mAuth = c.coord.authorizeR2(true, lease, "PUT", manifestKey);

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

        const res = yield* c.doLock.withPermits(1)(
          Effect.sync(() => {
            const out = c.coord.handleCallback(
              lease,
              { kind: "complete", manifest: manifestKey },
              c.nowMs,
            );

            if (out.ok) persistThenApply(c, out.effects);

            return out;
          }),
        );

        return { ok: res.ok, detail: res.ok ? "completed" : res.reason };
      }

      case "flush_drain": {
        if (!node.drainRequested) return { ok: false, detail: "not_draining" };

        const cp =
          node.committedParts.length > 0
            ? `progress/v2/${lease.day}/${lease.runnerKey}/checkpoint.json`
            : null;

        const res = yield* c.doLock.withPermits(1)(
          Effect.sync(() => {
            const out = c.coord.handleCallback(lease, { kind: "interrupted_deploy", cp }, c.nowMs);

            if (out.ok) persistThenApply(c, out.effects);

            return out;
          }),
        );

        return { ok: res.ok, detail: res.ok ? "drained" : res.reason };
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
    const st = c.coord.state();

    const runnerTags: Array<
      readonly [
        AutonomousRunnerKey,
        { readonly tag: string; readonly day: typeof IngestionDay.Type | null },
      ]
    > = [];

    const autonomousClaimedByDay: Array<readonly [AutonomousRunnerKey, typeof IngestionDay.Type]> =
      [];

    for (const [k, r] of c.coord.runners) {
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
        c.coord.day,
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
      day: c.coord.day,
      nowMs: c.nowMs,
      draining: st.drainUntil !== null && c.nowMs < st.drainUntil,
      runnerTags,
      activePublishKey: st.activePublish?.runnerKey ?? null,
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
      liveLeaseViolation: c.liveLeaseViolation,
      doubleCommitViolation: c.doubleCommitViolation,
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

    // Invariant 5: Everything ends (after settle_to_end, every runner is terminal and caps hold).
    if (w.state.settled) {
      for (const [runnerKey, info] of snap.runnerTags) {
        assert(
          info.tag === "PUBLISHED" || info.tag === "HELD_FAILED" || info.tag === "REJECTED",
          "everything-ends",
          `runner ${runnerKey} stuck in non-terminal state ${info.tag}`,
        );
      }

      assert(
        snap.activePublishKey === null,
        "everything-ends",
        `activePublish still held by ${String(snap.activePublishKey)} after settle`,
      );
    }

    for (const runner of w.apps.coordinator.coord.runners.values()) {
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
      w.apps.coordinator.coord.runners,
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
  },
});
