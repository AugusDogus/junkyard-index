import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { activeIngestionSources, type IngestionSource } from "@junkyard-index/inventory/source";
import type { IngestionDay, IngestionSourceDay, KernelUsageEvent } from "./contracts.ts";
import {
  classifyIngestionFailure,
  EXTERNAL_FAILURE_ALERT_THRESHOLD,
  formatInternalRetryCapExceededError,
  internalRetryDelayMs,
  isExternalRefusalError,
  MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
  MAX_CONSECUTIVE_INTERNAL_RETRIES,
  refusalRetryDelayMs,
  RETRY_DELAY_MS,
  sharedOriginConcurrencyLimit,
  sharedOriginGroup,
} from "./schedule.ts";
import { METERED_KERNEL_SOURCES } from "./source-context.ts";

export const WATCHDOG_INTERVAL_MS = 60_000;
export const WATCHDOG_HEARTBEAT_TIMEOUT_MS = 180_000;
export const PUBLISH_TIMEOUT_MS = 10 * 60_000;
export const MAX_ZERO_PROGRESS_CRASH_RESTARTS = 3;
export const MAX_TOTAL_CRASH_RESTARTS_PER_DAY = 6;
export const MAX_LAUNCH_TIMEOUTS_PER_DAY = 3;
export const FAILURE_RETRY_DELAY_MS = RETRY_DELAY_MS;
export const MAX_COOLDOWNS_PER_DAY = 8;
export const MAX_PUBLISH_ATTEMPTS = 4;
export const PUBLISH_RETRY_BASE_DELAY_MS = 15_000;
export const PUBLISH_RETRY_MAX_DELAY_MS = 60_000;
export const PUBLISH_PAUSED_RETRY_DELAY_MS = 60_000;
export const MAX_AUTONOMOUS_DRAIN_TTL_MS = 15 * 60_000;
export const AUTONOMOUS_RUN_ID_PREFIX = "auto-";

export type UrgiisTenantCode = keyof typeof URGIIS_TENANTS;

export type AutonomousRunnerKey = Exclude<IngestionSource, "urgiis"> | `urgiis:${UrgiisTenantCode}`;

export const URGIIS_TENANT_CODES: readonly UrgiisTenantCode[] = Object.values(URGIIS_TENANTS).map(
  (t) => t.code,
);

const BOAT = new Set("stroud,united,ace-iowa,lentini,dings,premier,junior-sinn,az".split(","));

declare const LIVE_LEASE: unique symbol;
declare const STORAGE_GRANT: unique symbol;
declare const PUBLISH_PERMIT: unique symbol;

type Day = typeof IngestionDay.Type;

export interface ActiveRunLease {
  readonly runId: string;
  readonly leaseToken: string;
  readonly runnerKey: AutonomousRunnerKey;
  readonly day: Day;
}

type LiveLease = ActiveRunLease & { readonly [LIVE_LEASE]: true };

export interface ScopedStorageGrant {
  readonly lease: LiveLease;
  readonly op: "GET" | "PUT" | "DELETE";
  readonly key: string;
  readonly [STORAGE_GRANT]: true;
}

export interface PublishPermit {
  readonly runnerKey: AutonomousRunnerKey;
  readonly runId: string;
  readonly manifest: string;
  readonly day?: Day;
  readonly attempt?: number;
  readonly planStartedAt?: number;
  readonly republish?: boolean;
  readonly [PUBLISH_PERMIT]: true;
}

interface Meta {
  readonly cp: string | null;
  readonly crashes: number;
  readonly totalCrashes: number;
  readonly launchTimeouts: number;
  readonly fails: number;
  readonly cooldowns: number;
  readonly internalRetries?: number;
  readonly totalInternalRetries?: number;
  readonly republish?: boolean;
}

type Creds = Pick<ActiveRunLease, "runnerKey" | "runId" | "leaseToken">;

export type AutonomousRunnerState =
  | { readonly tag: "IDLE" }
  | { readonly tag: "QUEUED_GROUP" | "INTERRUPTED_DEPLOY"; readonly day: Day; readonly meta: Meta }
  | {
      readonly tag: "RUNNING";
      readonly day: Day;
      readonly lease: ActiveRunLease;
      readonly beatAt: number;
      readonly everBeat: boolean;
      readonly prog: number;
      readonly startCp: string | null;
      readonly meta: Meta;
    }
  | {
      readonly tag: "COOLDOWN";
      readonly day: Day;
      readonly retryAt: number;
      readonly kind: "refusal" | "transient";
      readonly meta: Meta;
      readonly lastError?: string;
    }
  | {
      readonly tag: "PUBLISH_QUEUED" | "PUBLISHING";
      readonly day: Day;
      readonly runId: string;
      readonly manifest: string;
      readonly fails: number;
      readonly tries: number;
      readonly startedAt: number;
      readonly retryAt?: number;
      readonly paused?: boolean;
      readonly planStartedAt?: number;
      readonly republish?: boolean;
    }
  | {
      readonly tag: "PUBLISHED";
      readonly day: Day;
      readonly runId: string;
      readonly accepted: number;
    }
  | {
      readonly tag: "HELD_FAILED";
      readonly day: Day;
      readonly error: string;
      readonly fails: number;
    }
  | { readonly tag: "REJECTED"; readonly day: Day; readonly error: string };

export interface CoordinatorSnapshot {
  readonly day: Day;
  readonly drainUntil: number | null;
  readonly activePublish: Omit<PublishPermit, typeof PUBLISH_PERMIT> | null;
  readonly publishQueue: readonly AutonomousRunnerKey[];
  readonly pendingTriggers?: ReadonlyArray<readonly [AutonomousRunnerKey, Day]>;
  readonly runners: ReadonlyArray<readonly [AutonomousRunnerKey, AutonomousRunnerState]>;
}

export type ContainerCallback =
  | { readonly kind: "heartbeat"; readonly prog: number; readonly cp: string | null }
  | { readonly kind: "complete"; readonly manifest: string }
  | {
      readonly kind: "failed";
      readonly error: string;
      readonly cp: string | null;
      readonly kernelUsageEvents?: readonly KernelUsageEvent[];
    }
  | {
      readonly kind: "cooldown";
      readonly retryMs: number;
      readonly mode: "refusal" | "transient";
      readonly cp: string | null;
      readonly kernelUsageEvents?: readonly KernelUsageEvent[];
    }
  | {
      readonly kind: "interrupted_deploy";
      readonly cp: string | null;
      readonly kernelUsageEvents?: readonly KernelUsageEvent[];
    };

export type CoordinatorEffect =
  | { readonly tag: "StartContainer"; readonly lease: ActiveRunLease; readonly cp: string | null }
  | {
      readonly tag: "DestroyContainer" | "RequestCheckpointAndStop";
      readonly key: AutonomousRunnerKey;
      readonly runId: string;
    }
  | { readonly tag: "StartPublish"; readonly permit: PublishPermit }
  | {
      readonly tag: "MergeKernelUsage";
      readonly key: AutonomousRunnerKey;
      readonly runId: string;
      readonly day: Day;
      readonly events?: readonly KernelUsageEvent[];
    }
  | {
      readonly tag: "NotifyFailureThreshold";
      readonly key: AutonomousRunnerKey;
      readonly day: Day;
      readonly failedAttempts: number;
      readonly error: string;
    };

export type PublishOutcome =
  | { readonly kind: "published"; readonly accepted: number }
  | { readonly kind: "paused"; readonly error: string }
  | { readonly kind: "held_failed" | "rejected"; readonly error: string };

const EMPTY_META: Meta = {
  cp: null,
  crashes: 0,
  totalCrashes: 0,
  launchTimeouts: 0,
  fails: 0,
  cooldowns: 0,
};

const BAD_KEY_RE = /%(?:2e|2f|5c|00)|\\/iu;
const RECORDING_RE = /^chunk-\d+\.rec$/u;
const COMPLETE_RE = /^complete-([A-Za-z0-9._-]+)\.json$/u;

const hash256 = (s: string) => createHash("sha256").update(s).digest();

function deny<S extends 401 | 403 | 409>(status: S, reason: string) {
  return { ok: false as const, status, reason };
}

export const sanitizeAutonomousSegment = (s: string) =>
  s.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128) || "run";

const isUrgiisRunner = (k: AutonomousRunnerKey): k is `urgiis:${UrgiisTenantCode}` =>
  k.startsWith("urgiis:");

export const sourceOfRunnerKey = (k: AutonomousRunnerKey): IngestionSource =>
  isUrgiisRunner(k) ? "urgiis" : k;

export const tenantOfRunnerKey = (k: AutonomousRunnerKey): UrgiisTenantCode | null =>
  isUrgiisRunner(k) ? (URGIIS_TENANT_CODES.find((c) => c === k.slice(7)) ?? null) : null;

export function tenantYardCodes(tenantCode: UrgiisTenantCode): readonly [string, ...string[]] {
  const tenant = URGIIS_TENANTS[tenantCode];

  if ("minimumByYard" in tenant) {
    const codes = Object.keys(tenant.minimumByYard);
    const [first, ...rest] = codes;

    if (first !== undefined) return [first, ...rest];
  }

  return [tenant.yard.code];
}

export function parseAutonomousSources(raw: string | undefined): readonly AutonomousRunnerKey[] {
  const s = raw?.trim();

  if (!s) return [];

  const nonUrg: readonly AutonomousRunnerKey[] = activeIngestionSources.flatMap((x) =>
    x === "urgiis" ? [] : [x],
  );

  const allUrg: readonly AutonomousRunnerKey[] = URGIIS_TENANT_CODES.map(
    (c): AutonomousRunnerKey => `urgiis:${c}`,
  );

  if (s === "*" || s.toLowerCase() === "all") return [...nonUrg, ...allUrg];

  const byKey = new Map<string, AutonomousRunnerKey>([...nonUrg, ...allUrg].map((k) => [k, k]));
  const out = new Set<AutonomousRunnerKey>();

  for (const t of s.split(",").map((p) => p.trim())) {
    if (t === "urgiis") allUrg.forEach((k) => out.add(k));
    else {
      const m = byKey.get(t);

      if (m) out.add(m);
    }
  }

  return [...out];
}

export function filterLegacyEnabledSources(
  enabled: readonly IngestionSource[],
  autonomous: readonly AutonomousRunnerKey[],
  activeToday: readonly AutonomousRunnerKey[] = [],
  dayRows: readonly IngestionSourceDay[] = [],
): readonly IngestionSource[] {
  const claimed = new Set<IngestionSource>([...autonomous, ...activeToday].map(sourceOfRunnerKey));

  for (const r of dayRows) {
    if (r.lastRunId?.startsWith(AUTONOMOUS_RUN_ID_PREFIX)) claimed.add(r.source);
  }

  return enabled.filter((s) => !claimed.has(s));
}

export function canStartAutonomousRunner(
  key: AutonomousRunnerKey,
  day: Day,
  autonomous: readonly AutonomousRunnerKey[],
  legacyDays: readonly IngestionSourceDay[],
) {
  if (!autonomous.includes(key)) return { allowed: false as const, reason: `${key} not enabled.` };

  const src = sourceOfRunnerKey(key);

  const owned = legacyDays.some(
    (d) =>
      d.day === day &&
      d.source === src &&
      (d.attempts > 0 || d.published || d.validationRejected) &&
      !d.lastRunId?.startsWith(AUTONOMOUS_RUN_ID_PREFIX),
  );

  return owned
    ? { allowed: false as const, reason: `Legacy owns ${src} on ${day}.` }
    : { allowed: true as const };
}

export function runnerSharedGroup(key: AutonomousRunnerKey, boatLimit = 2) {
  const t = tenantOfRunnerKey(key);

  if (t === "lambert") return { group: "urg:66.42.115.19", limit: 1 };

  if (t === "tilghmans")
    return { group: "urg:aws", limit: sharedOriginConcurrencyLimit("urg:aws") };

  if (t !== null) {
    return BOAT.has(t) ? { group: "boat", limit: Math.max(1, Math.floor(boatLimit)) } : null;
  }

  const g = sharedOriginGroup(sourceOfRunnerKey(key));

  return g === null ? null : { group: g, limit: sharedOriginConcurrencyLimit(g) };
}

export function mintRunLease(
  runnerKey: AutonomousRunnerKey,
  day: Day,
  nowMs: number,
  suffix = randomBytes(4).toString("hex"),
  leaseToken = randomBytes(32).toString("hex"),
): ActiveRunLease {
  const runId = `${AUTONOMOUS_RUN_ID_PREFIX}${sanitizeAutonomousSegment(runnerKey)}-${day}-${nowMs}-${suffix}`;

  return { runId, leaseToken, runnerKey, day };
}

function verifyActiveLease(
  runners: ReadonlyMap<AutonomousRunnerKey, AutonomousRunnerState>,
  creds: Creds,
) {
  const runner = runners.get(creds.runnerKey);

  if (
    runner?.tag !== "RUNNING" ||
    runner.lease.runId !== creds.runId ||
    !timingSafeEqual(hash256(runner.lease.leaseToken), hash256(creds.leaseToken))
  ) {
    return deny(409, `Invalid or stale lease for ${creds.runnerKey}.`);
  }

  // SAFETY: single LiveLease gatekeeper after runId and constant-time leaseToken verification.
  return { ok: true as const, runner, liveLease: runner.lease as LiveLease };
}

export function isSafeR2Key(key: string): boolean {
  return !(
    !key ||
    key.startsWith("/") ||
    key.endsWith("/") ||
    BAD_KEY_RE.test(key) ||
    [...key].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) ||
    !key.split("/").every((s) => s.length > 0 && s !== "." && s !== "..")
  );
}

export function authorizeScopedR2Key(
  secretOk: boolean,
  runners: ReadonlyMap<AutonomousRunnerKey, AutonomousRunnerState>,
  creds: Creds,
  op: "GET" | "PUT" | "DELETE",
  key: string,
) {
  if (!secretOk) return deny(401, "Invalid container secret.");

  const v = verifyActiveLease(runners, creds);

  if (!v.ok) return v;

  if (!isSafeR2Key(key)) return deny(403, "Rejected traversal or malformed R2 key.");

  const lease = v.liveLease;
  const run = sanitizeAutonomousSegment(lease.runId);
  const prog = `progress/v2/${lease.day}/${lease.runnerKey}/`;
  const term = `terminal-checkpoint-state/v1/${lease.runnerKey}/`;
  const rec = `recordings/v1/${lease.day}/${sourceOfRunnerKey(lease.runnerKey)}/${run}/`;

  const ok =
    (key.startsWith(prog) && (COMPLETE_RE.exec(key.slice(prog.length))?.[1] ?? run) === run) ||
    key.startsWith(`checkpoint-state/v1/${lease.day}/${lease.runnerKey}/`) ||
    (key.startsWith(term) &&
      op !== "DELETE" &&
      (op !== "PUT" || key.startsWith(`${term}${run}/`))) ||
    (key.startsWith(rec) && op === "PUT" && RECORDING_RE.test(key.slice(rec.length)));

  if (!ok) return deny(403, `Key "${key}" outside lease scope.`);

  // SAFETY: single ScopedStorageGrant gatekeeper after secret, LiveLease, and key-prefix checks.
  return { ok: true as const, grant: { lease, op, key } as ScopedStorageGrant };
}

const isTerminal = (r: AutonomousRunnerState) =>
  r.tag === "PUBLISHED" || r.tag === "HELD_FAILED" || r.tag === "REJECTED";

function utcDayEndMs(day: Day): number {
  return Date.parse(`${day}T00:00:00.000Z`) + 86_400_000;
}

export function createCoordinator(
  day: Day,
  leaseFactory: (k: AutonomousRunnerKey, d: Day, ms: number) => ActiveRunLease = mintRunLease,
  initial?: CoordinatorSnapshot,
  canLaunchPending: (k: AutonomousRunnerKey, d: Day) => boolean = () => true,
  isRunnerEnabled: (k: AutonomousRunnerKey) => boolean = () => true,
  isRunnerPaused: (k: AutonomousRunnerKey) => boolean = () => false,
  isPauseCheckUnavailable: () => boolean = () => false,
) {
  let currentDay: Day = initial?.day ?? day;
  const runners = new Map<AutonomousRunnerKey, AutonomousRunnerState>(initial?.runners ?? []);
  const publishQueue: AutonomousRunnerKey[] = [...(initial?.publishQueue ?? [])];
  const pendingTriggers = new Map<AutonomousRunnerKey, Day>(initial?.pendingTriggers ?? []);
  let drainUntil: number | null = initial?.drainUntil ?? null;

  // SAFETY: PublishPermit rehydrated from persisted CoordinatorSnapshot owned by this DO.
  let activePublish: PublishPermit | null = (initial?.activePublish ??
    null) as PublishPermit | null;

  const isDraining = (ms: number) => drainUntil !== null && ms < drainUntil;

  const pruneDisabled = () => {
    for (const [k, r] of [...runners]) {
      if (
        !isRunnerEnabled(k) &&
        (r.tag === "COOLDOWN" || r.tag === "QUEUED_GROUP" || r.tag === "INTERRUPTED_DEPLOY")
      ) {
        runners.set(k, { tag: "IDLE" });
      }
    }

    for (const [k] of [...pendingTriggers]) {
      if (!isRunnerEnabled(k)) pendingTriggers.delete(k);
    }
  };

  const hasCap = (group: string, base: number, ms: number) => {
    let active = 0;
    let limit = base;

    for (const [k, r] of runners) {
      if (runnerSharedGroup(k)?.group !== group) continue;

      if (r.tag === "RUNNING") active += 1;
      else if (r.tag === "COOLDOWN" && r.kind === "refusal") {
        if (ms < r.retryAt) return false;

        limit = 1;
      } else if (
        r.tag === "COOLDOWN" &&
        r.lastError !== undefined &&
        isExternalRefusalError(r.lastError)
      ) {
        limit = 1;
      }
    }

    return active < limit;
  };

  const launch = (
    key: AutonomousRunnerKey,
    runDay: Day,
    meta: Meta,
    ms: number,
    fx: CoordinatorEffect[],
  ) => {
    if (!isRunnerEnabled(key) || isRunnerPaused(key)) {
      runners.set(key, { tag: "IDLE" });

      return;
    }

    if (isPauseCheckUnavailable()) {
      const existing = runners.get(key);

      if (
        !existing ||
        existing.tag === "RUNNING" ||
        existing.tag === "IDLE" ||
        isTerminal(existing)
      ) {
        runners.set(key, { tag: "INTERRUPTED_DEPLOY", day: runDay, meta });
      }

      return;
    }

    const g = runnerSharedGroup(key);

    if (g && !hasCap(g.group, g.limit, ms)) {
      runners.delete(key);
      runners.set(key, { tag: "QUEUED_GROUP", day: runDay, meta });

      return;
    }

    const lease = leaseFactory(key, runDay, ms);
    fx.push({ tag: "StartContainer", lease, cp: meta.cp });
    runners.set(key, {
      tag: "RUNNING",
      day: runDay,
      lease,
      beatAt: ms,
      everBeat: false,
      prog: 0,
      startCp: meta.cp,
      meta,
    });
  };

  const publishRetryDelayMs = (tries: number) =>
    Math.min(PUBLISH_RETRY_MAX_DELAY_MS, PUBLISH_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, tries - 1));

  const enqueueKernelUsageMerge = (
    fx: CoordinatorEffect[],
    key: AutonomousRunnerKey,
    runId: string,
    runDay: Day,
    events?: readonly KernelUsageEvent[],
  ) => {
    if (!METERED_KERNEL_SOURCES.has(sourceOfRunnerKey(key))) return;

    fx.push({
      tag: "MergeKernelUsage",
      key,
      runId,
      day: runDay,
      ...(events && events.length > 0 ? { events } : undefined),
    });
  };

  const enqueuePub = (
    key: AutonomousRunnerKey,
    runDay: Day,
    runId: string,
    manifest: string,
    fails: number,
    ms: number,
    republish?: boolean,
    tries = 0,
    planStartedAt?: number,
    retryAt?: number,
    paused?: boolean,
  ) => {
    const dayStart = Date.parse(`${runDay}T00:00:00.000Z`);
    const dayEnd = Date.parse(`${runDay}T23:59:59.999Z`);

    const anchored =
      planStartedAt ?? (ms >= dayStart ? Math.min(Math.trunc(ms), dayEnd) : undefined);

    const isPaused = Boolean(paused) || isRunnerPaused(key);

    publishQueue.push(key);
    runners.set(key, {
      tag: "PUBLISH_QUEUED",
      day: runDay,
      runId,
      manifest,
      fails,
      tries,
      startedAt: 0,
      ...(retryAt !== undefined ? { retryAt } : undefined),
      ...(isPaused ? { paused: true } : undefined),
      ...(anchored !== undefined ? { planStartedAt: anchored } : undefined),
      ...(republish ? { republish: true } : undefined),
    });
  };

  const pump = (ms: number, fx: CoordinatorEffect[]) => {
    pruneDisabled();

    if (!isDraining(ms)) {
      drainUntil = null;

      for (const [k, r] of [...runners]) {
        if (r.tag === "INTERRUPTED_DEPLOY") launch(k, r.day, r.meta, ms, fx);
        else if (r.tag === "QUEUED_GROUP") {
          const g = runnerSharedGroup(k);

          if (!g || hasCap(g.group, g.limit, ms)) launch(k, r.day, r.meta, ms, fx);
        }
      }
    }

    if (!isPauseCheckUnavailable()) {
      for (const [k, pendingDay] of [...pendingTriggers]) {
        const r = runners.get(k);

        if (!r || r.tag === "IDLE" || (isTerminal(r) && r.day < pendingDay)) {
          pendingTriggers.delete(k);

          if (isRunnerEnabled(k) && !isRunnerPaused(k) && canLaunchPending(k, pendingDay))
            parkOrLaunch(k, pendingDay, EMPTY_META, ms, fx);
        }
      }
    }

    if (activePublish === null && publishQueue.length > 0 && !isPauseCheckUnavailable()) {
      let readyIdx = -1;

      for (let i = 0; i < publishQueue.length;) {
        const key = publishQueue[i];
        const prev = key ? runners.get(key) : undefined;

        if (!key || prev?.tag !== "PUBLISH_QUEUED") {
          publishQueue.splice(i, 1);
          continue;
        }

        if (isRunnerPaused(key)) {
          if (!prev.paused) runners.set(key, { ...prev, paused: true });

          i += 1;
          continue;
        }

        if (prev.retryAt === undefined || ms >= prev.retryAt) {
          readyIdx = i;
          break;
        }

        i += 1;
      }

      if (readyIdx >= 0) {
        const [key] = publishQueue.splice(readyIdx, 1);
        const prev = key ? runners.get(key) : undefined;

        if (key && prev?.tag === "PUBLISH_QUEUED") {
          const nextTries = prev.tries + 1;

          // SAFETY: single PublishPermit gatekeeper when activePublish is null.
          activePublish = {
            runnerKey: key,
            runId: prev.runId,
            manifest: prev.manifest,
            day: prev.day,
            attempt: nextTries,
            ...(prev.planStartedAt !== undefined
              ? { planStartedAt: prev.planStartedAt }
              : undefined),
            ...(prev.republish ? { republish: true } : undefined),
          } as PublishPermit;
          fx.push({ tag: "StartPublish", permit: activePublish });
          const { retryAt: _clearedRetryAt, paused: _clearedPaused, ...restPrev } = prev;
          runners.set(key, { ...restPrev, tag: "PUBLISHING", tries: nextTries, startedAt: ms });
        }
      }
    }
  };

  const parkOrLaunch = (
    key: AutonomousRunnerKey,
    runDay: Day,
    meta: Meta,
    ms: number,
    fx: CoordinatorEffect[],
  ) => {
    if (!isRunnerEnabled(key) || isRunnerPaused(key)) {
      runners.set(key, { tag: "IDLE" });

      return;
    }

    if (isDraining(ms) || isPauseCheckUnavailable())
      runners.set(key, { tag: "INTERRUPTED_DEPLOY", day: runDay, meta });
    else launch(key, runDay, meta, ms, fx);
  };

  const markPublished = (
    key: AutonomousRunnerKey,
    runDay: Day,
    runId: string,
    accepted: number,
  ) => {
    const idx = publishQueue.indexOf(key);

    if (idx >= 0) publishQueue.splice(idx, 1);

    runners.set(key, { tag: "PUBLISHED", day: runDay, runId, accepted });
  };

  const holdFailedWithAlert = (
    key: AutonomousRunnerKey,
    runDay: Day,
    priorFails: number,
    error: string,
    fx: CoordinatorEffect[],
    incrementFails = true,
  ) => {
    const fails = incrementFails ? priorFails + 1 : priorFails;

    if (priorFails < EXTERNAL_FAILURE_ALERT_THRESHOLD) {
      fx.push({
        tag: "NotifyFailureThreshold",
        key,
        day: runDay,
        failedAttempts: fails,
        error,
      });
    }

    runners.set(key, { tag: "HELD_FAILED", day: runDay, error, fails });
  };

  const finishPublish = (
    cur: Extract<AutonomousRunnerState, { readonly tag: "PUBLISH_QUEUED" | "PUBLISHING" }>,
    key: AutonomousRunnerKey,
    outcome: PublishOutcome,
    ms: number,
    fx: CoordinatorEffect[],
  ) => {
    activePublish = null;

    if (outcome.kind === "published") markPublished(key, cur.day, cur.runId, outcome.accepted);
    else if (outcome.kind === "rejected") {
      runners.set(key, { tag: "REJECTED", day: cur.day, error: outcome.error });
      enqueueKernelUsageMerge(fx, key, cur.runId, cur.day);
    } else if (outcome.kind === "paused")
      enqueuePub(
        key,
        cur.day,
        cur.runId,
        cur.manifest,
        cur.fails,
        ms,
        cur.republish,
        Math.max(0, cur.tries - 1),
        cur.planStartedAt,
        ms + PUBLISH_PAUSED_RETRY_DELAY_MS,
        true,
      );
    else if (cur.tries < MAX_PUBLISH_ATTEMPTS)
      enqueuePub(
        key,
        cur.day,
        cur.runId,
        cur.manifest,
        cur.fails + 1,
        ms,
        cur.republish,
        cur.tries,
        cur.planStartedAt,
        ms + publishRetryDelayMs(cur.tries),
      );
    else {
      holdFailedWithAlert(
        key,
        cur.day,
        Math.max(0, cur.fails - (cur.tries - 1)),
        outcome.error,
        fx,
      );
      enqueueKernelUsageMerge(fx, key, cur.runId, cur.day);
    }

    pump(ms, fx);
  };

  const reconcilePublish = (
    ms: number,
    committed: ReadonlySet<string> | undefined,
    force: boolean,
    fx: CoordinatorEffect[],
  ) => {
    if (committed) {
      for (const qk of [...publishQueue]) {
        const qr = runners.get(qk);

        if (qr?.tag === "PUBLISH_QUEUED" && committed.has(qr.runId))
          markPublished(qk, qr.day, qr.runId, 0);
      }
    }

    if (activePublish === null) return;

    const key = activePublish.runnerKey;
    const cur = runners.get(key);

    if (cur?.tag !== "PUBLISHING" || cur.runId !== activePublish.runId) {
      activePublish = null;

      return;
    }

    if (!force && ms - cur.startedAt <= PUBLISH_TIMEOUT_MS) return;

    const outcome: PublishOutcome = committed?.has(cur.runId)
      ? { kind: "published", accepted: 0 }
      : { kind: "held_failed", error: "Publish timed out after max attempts." };

    finishPublish(cur, key, outcome, ms, fx);
  };

  const advanceDay = (nextDay: Day) => {
    if (nextDay > currentDay) currentDay = nextDay;
  };

  const state = () => ({
    day: currentDay,
    drainUntil,
    activePublish,
    publishQueue: [...publishQueue],
    pendingTriggers: [...pendingTriggers.entries()],
  });

  return {
    get day(): Day {
      return currentDay;
    },
    get runners(): ReadonlyMap<AutonomousRunnerKey, AutonomousRunnerState> {
      return runners;
    },
    state,
    snapshot: (): CoordinatorSnapshot => ({
      ...state(),
      activePublish: activePublish
        ? {
            runnerKey: activePublish.runnerKey,
            runId: activePublish.runId,
            manifest: activePublish.manifest,
            ...(activePublish.day !== undefined ? { day: activePublish.day } : undefined),
            ...(activePublish.attempt !== undefined
              ? { attempt: activePublish.attempt }
              : undefined),
            ...(activePublish.planStartedAt !== undefined
              ? { planStartedAt: activePublish.planStartedAt }
              : undefined),
            ...(activePublish.republish ? { republish: true } : undefined),
          }
        : null,
      runners: [...runners.entries()],
    }),
    advanceDay,
    authorizeR2: (secretOk: boolean, creds: Creds, op: "GET" | "PUT" | "DELETE", key: string) =>
      authorizeScopedR2Key(secretOk, runners, creds, op, key),
    trigger(key: AutonomousRunnerKey, ms: number, triggerDay: Day = currentDay, republish = false) {
      if (triggerDay > currentDay) advanceDay(triggerDay);

      if (!isRunnerEnabled(key) || isRunnerPaused(key) || isPauseCheckUnavailable()) {
        return {
          ok: false as const,
          skipped: !isRunnerEnabled(key) ? ("not_enabled" as const) : ("paused" as const),
          effects: [] as const,
        };
      }

      const cur = runners.get(key);

      const canStart =
        !cur ||
        cur.tag === "IDLE" ||
        (isTerminal(cur) && (cur.day < triggerDay || (republish && cur.day === triggerDay)));

      if (!canStart) {
        if (!isTerminal(cur) && cur.day < triggerDay) {
          const prev = pendingTriggers.get(key);

          if (!prev || triggerDay > prev) pendingTriggers.set(key, triggerDay);
        }

        return { ok: false as const, skipped: "already_active" as const, effects: [] as const };
      }

      const queuedDay = pendingTriggers.get(key);

      if (queuedDay !== undefined && queuedDay <= triggerDay) pendingTriggers.delete(key);

      const fx: CoordinatorEffect[] = [];
      parkOrLaunch(
        key,
        triggerDay,
        republish ? { ...EMPTY_META, republish: true } : EMPTY_META,
        ms,
        fx,
      );

      return { ok: true as const, effects: fx };
    },
    handleCallback(creds: Creds, cb: ContainerCallback, ms: number) {
      const v = verifyActiveLease(runners, creds);

      if (!v.ok) return v;

      const r = v.runner;
      const fx: CoordinatorEffect[] = [];

      if (cb.kind === "heartbeat") {
        const nextCp = cb.cp ?? r.meta.cp;
        const advanced = nextCp !== null && nextCp !== r.startCp;

        const meta: Meta = {
          ...r.meta,
          cp: nextCp,
          ...(advanced ? { internalRetries: 0 } : undefined),
        };

        runners.set(creds.runnerKey, {
          ...r,
          beatAt: ms,
          everBeat: true,
          prog: Math.max(r.prog, cb.prog),
          meta,
        });

        return { ok: true as const, effects: fx };
      }

      fx.push({ tag: "DestroyContainer", key: creds.runnerKey, runId: creds.runId });

      if (cb.kind === "complete") {
        enqueuePub(
          creds.runnerKey,
          r.day,
          creds.runId,
          cb.manifest,
          r.meta.fails,
          ms,
          r.meta.republish,
        );
      } else if (cb.kind === "failed") {
        enqueueKernelUsageMerge(fx, creds.runnerKey, creds.runId, r.day, cb.kernelUsageEvents);

        if (!isRunnerEnabled(creds.runnerKey)) {
          runners.set(creds.runnerKey, { tag: "IDLE" });
        } else {
          const classification = classifyIngestionFailure(cb.error);
          const dayEnd = utcDayEndMs(r.day);
          const nextCp = cb.cp ?? r.meta.cp;
          const madeProgress = nextCp !== null && nextCp !== r.startCp;

          if (classification.kind === "internal") {
            const consecutiveInternal = madeProgress ? 1 : (r.meta.internalRetries ?? 0) + 1;
            const totalInternal = (r.meta.totalInternalRetries ?? 0) + 1;

            if (consecutiveInternal <= MAX_CONSECUTIVE_INTERNAL_RETRIES) {
              const meta: Meta = {
                ...r.meta,
                cp: nextCp,
                internalRetries: consecutiveInternal,
                totalInternalRetries: totalInternal,
              };

              const retryAt = ms + internalRetryDelayMs(consecutiveInternal);
              const hitCeiling = totalInternal >= MAX_CHECKPOINT_ATTEMPTS_PER_DAY;

              if (hitCeiling) {
                holdFailedWithAlert(creds.runnerKey, r.day, r.meta.fails, cb.error, fx, false);
              } else {
                runners.set(
                  creds.runnerKey,
                  retryAt >= dayEnd
                    ? { tag: "HELD_FAILED", day: r.day, error: cb.error, fails: r.meta.fails }
                    : {
                        tag: "COOLDOWN",
                        day: r.day,
                        retryAt,
                        kind: "transient",
                        meta,
                        lastError: cb.error,
                      },
                );
              }
            } else {
              const escalatedError = formatInternalRetryCapExceededError(cb.error);
              const fails = r.meta.fails + 1;

              const meta: Meta = {
                ...r.meta,
                cp: nextCp,
                fails,
                internalRetries: MAX_CONSECUTIVE_INTERNAL_RETRIES,
                totalInternalRetries: totalInternal,
              };

              if (fails === EXTERNAL_FAILURE_ALERT_THRESHOLD) {
                fx.push({
                  tag: "NotifyFailureThreshold",
                  key: creds.runnerKey,
                  day: r.day,
                  failedAttempts: fails,
                  error: escalatedError,
                });
              }

              const retryAt = ms + FAILURE_RETRY_DELAY_MS;

              runners.set(
                creds.runnerKey,
                retryAt >= dayEnd
                  ? { tag: "HELD_FAILED", day: r.day, error: escalatedError, fails }
                  : {
                      tag: "COOLDOWN",
                      day: r.day,
                      retryAt,
                      kind: "transient",
                      meta,
                      lastError: escalatedError,
                    },
              );
            }
          } else {
            const fails = r.meta.fails + 1;
            const meta: Meta = { ...r.meta, cp: nextCp, fails, internalRetries: 0 };

            if (fails === EXTERNAL_FAILURE_ALERT_THRESHOLD) {
              fx.push({
                tag: "NotifyFailureThreshold",
                key: creds.runnerKey,
                day: r.day,
                failedAttempts: fails,
                error: cb.error,
              });
            }

            const delayMs =
              classification.kind === "external_refusal"
                ? refusalRetryDelayMs(fails)
                : FAILURE_RETRY_DELAY_MS;

            const retryAt = ms + delayMs;

            runners.set(
              creds.runnerKey,
              retryAt >= dayEnd
                ? { tag: "HELD_FAILED", day: r.day, error: cb.error, fails }
                : {
                    tag: "COOLDOWN",
                    day: r.day,
                    retryAt,
                    kind: "transient",
                    meta,
                    lastError: cb.error,
                  },
            );
          }
        }
      } else if (cb.kind === "cooldown") {
        enqueueKernelUsageMerge(fx, creds.runnerKey, creds.runId, r.day, cb.kernelUsageEvents);

        if (!isRunnerEnabled(creds.runnerKey)) {
          runners.set(creds.runnerKey, { tag: "IDLE" });
        } else {
          const cooldowns = r.meta.cooldowns + 1;
          const nextCp = cb.cp ?? r.meta.cp;
          const advanced = nextCp !== null && nextCp !== r.startCp;

          const meta: Meta = {
            ...r.meta,
            cp: nextCp,
            cooldowns,
            ...(advanced ? { internalRetries: 0 } : undefined),
          };

          if (cooldowns > MAX_COOLDOWNS_PER_DAY) {
            holdFailedWithAlert(
              creds.runnerKey,
              r.day,
              r.meta.fails,
              `Exceeded daily cooldown cap (${MAX_COOLDOWNS_PER_DAY}).`,
              fx,
            );
          } else {
            runners.set(creds.runnerKey, {
              tag: "COOLDOWN",
              day: r.day,
              retryAt: ms + Math.max(1_000, Math.ceil(cb.retryMs)),
              kind: cb.mode,
              meta,
            });
          }
        }
      } else {
        enqueueKernelUsageMerge(fx, creds.runnerKey, creds.runId, r.day, cb.kernelUsageEvents);
        const nextCp = cb.cp ?? r.meta.cp;
        const advanced = nextCp !== null && nextCp !== r.startCp;
        parkOrLaunch(
          creds.runnerKey,
          r.day,
          { ...r.meta, cp: nextCp, ...(advanced ? { internalRetries: 0 } : undefined) },
          ms,
          fx,
        );
      }

      pump(ms, fx);

      return { ok: true as const, effects: fx };
    },
    publishResult(permit: PublishPermit, outcome: PublishOutcome, ms: number) {
      const cur = runners.get(permit.runnerKey);

      if (
        cur?.tag === "PUBLISH_QUEUED" &&
        cur.runId === permit.runId &&
        outcome.kind === "published"
      ) {
        markPublished(permit.runnerKey, cur.day, cur.runId, outcome.accepted);

        return { ok: true as const, effects: [] as const };
      }

      if (
        activePublish?.runnerKey !== permit.runnerKey ||
        activePublish.runId !== permit.runId ||
        cur?.tag !== "PUBLISHING"
      ) {
        return deny(409, `${permit.runnerKey} is not active publisher.`);
      }

      const fx: CoordinatorEffect[] = [];
      finishPublish(cur, permit.runnerKey, outcome, ms, fx);

      return { ok: true as const, effects: fx };
    },
    recoverAfterRestart(ms: number, committedRunIds?: ReadonlySet<string>) {
      const fx: CoordinatorEffect[] = [];
      reconcilePublish(ms, committedRunIds, true, fx);
      pump(ms, fx);

      return { effects: fx };
    },
    setDrain(ms: number, ttlMs: number = MAX_AUTONOMOUS_DRAIN_TTL_MS) {
      const fx: CoordinatorEffect[] = [];
      const raw = Number.isFinite(ttlMs) ? Math.floor(ttlMs) : MAX_AUTONOMOUS_DRAIN_TTL_MS;
      drainUntil = ms + Math.max(1_000, Math.min(raw, MAX_AUTONOMOUS_DRAIN_TTL_MS));

      for (const [k, r] of runners) {
        if (r.tag === "RUNNING")
          fx.push({ tag: "RequestCheckpointAndStop", key: k, runId: r.lease.runId });
      }

      return { drainUntil, effects: fx };
    },
    clearDrain(ms: number) {
      const fx: CoordinatorEffect[] = [];
      drainUntil = null;
      pump(ms, fx);

      return { drainUntil, effects: fx };
    },
    watchdogTick(
      ms: number,
      manifests?: ReadonlyMap<AutonomousRunnerKey, Readonly<{ runId: string; manifest: string }>>,
      committedRunIds?: ReadonlySet<string>,
    ) {
      const fx: CoordinatorEffect[] = [];
      pruneDisabled();
      reconcilePublish(ms, committedRunIds, false, fx);

      for (const [k, r] of [...runners]) {
        if (r.tag === "RUNNING") {
          const found = manifests?.get(k);

          if (found?.runId === r.lease.runId) {
            fx.push({ tag: "DestroyContainer", key: k, runId: r.lease.runId });
            enqueuePub(k, r.day, r.lease.runId, found.manifest, r.meta.fails, ms, r.meta.republish);
          } else if (ms - r.beatAt > WATCHDOG_HEARTBEAT_TIMEOUT_MS) {
            fx.push({ tag: "DestroyContainer", key: k, runId: r.lease.runId });
            enqueueKernelUsageMerge(fx, k, r.lease.runId, r.day);

            if (!r.everBeat) {
              const launchTimeouts = r.meta.launchTimeouts + 1;

              if (launchTimeouts > MAX_LAUNCH_TIMEOUTS_PER_DAY) {
                holdFailedWithAlert(
                  k,
                  r.day,
                  r.meta.fails,
                  `Lost start before first heartbeat (${launchTimeouts} timeouts).`,
                  fx,
                );
              } else {
                parkOrLaunch(k, r.day, { ...r.meta, launchTimeouts }, ms, fx);
              }

              continue;
            }

            const advanced = r.meta.cp !== null && r.meta.cp !== r.startCp;
            const crashes = advanced ? 0 : r.meta.crashes + 1;
            const totalCrashes = r.meta.totalCrashes + 1;

            if (
              crashes > MAX_ZERO_PROGRESS_CRASH_RESTARTS ||
              totalCrashes > MAX_TOTAL_CRASH_RESTARTS_PER_DAY
            ) {
              holdFailedWithAlert(
                k,
                r.day,
                r.meta.fails,
                `Missed heartbeat >${WATCHDOG_HEARTBEAT_TIMEOUT_MS}ms (crashes=${crashes}, total=${totalCrashes}).`,
                fx,
              );
            } else parkOrLaunch(k, r.day, { ...r.meta, crashes, totalCrashes }, ms, fx);
          }
        } else if (r.tag === "COOLDOWN" && !isDraining(ms) && ms >= r.retryAt) {
          if (r.lastError !== undefined && ms >= utcDayEndMs(r.day)) {
            runners.set(k, {
              tag: "HELD_FAILED",
              day: r.day,
              error: r.lastError,
              fails: r.meta.fails,
            });
          } else {
            launch(k, r.day, r.meta, ms, fx);
          }
        }
      }

      pump(ms, fx);

      return { effects: fx };
    },
  };
}

export function projectSourceDayRollup(
  source: IngestionSource,
  expectedRunners: readonly AutonomousRunnerKey[],
  runners: ReadonlyMap<AutonomousRunnerKey, AutonomousRunnerState>,
  day?: Day,
) {
  const scoped = expectedRunners.filter((k) => sourceOfRunnerKey(k) === source);
  let publishedRunners = 0;
  const failed: { readonly runnerKey: AutonomousRunnerKey; readonly error: string }[] = [];
  const rejected: { readonly runnerKey: AutonomousRunnerKey; readonly error: string }[] = [];

  for (const runnerKey of scoped) {
    const r = runners.get(runnerKey);

    if (r === undefined || r.tag === "IDLE" || (day !== undefined && r.day !== day)) continue;

    if (r.tag === "PUBLISHED") publishedRunners += 1;
    else if (r.tag === "HELD_FAILED") failed.push({ runnerKey, error: r.error });
    else if (r.tag === "REJECTED") rejected.push({ runnerKey, error: r.error });
  }

  const published = scoped.length > 0 && publishedRunners === scoped.length;
  const problems = [...rejected, ...failed];
  const detail = problems.map((p) => `${p.runnerKey} (${p.error})`).join("; ");

  return {
    source,
    expectedRunners: scoped.length,
    publishedRunners,
    failedRunners: failed,
    rejectedRunners: rejected,
    published,
    validationRejected: !published && rejected.length > 0,
    lastError:
      problems.length === 0
        ? null
        : `${source} failed (${problems.length}/${scoped.length}): ${detail}`.slice(0, 1000),
    betterStackState: published
      ? ("published" as const)
      : problems.length > 0
        ? ("retrying" as const)
        : ("pending" as const),
  };
}

export const activeAutonomousSources = (snap: CoordinatorSnapshot | null): IngestionSource[] =>
  snap
    ? [
        ...new Set(
          snap.runners.flatMap(([k, r]) =>
            r.tag === "RUNNING" ||
            r.tag === "PUBLISHING" ||
            (r.tag === "PUBLISH_QUEUED" && !r.paused)
              ? [sourceOfRunnerKey(k)]
              : [],
          ),
        ),
      ]
    : [];

type SanitizedAutonomousRunnerState =
  | Exclude<AutonomousRunnerState, { readonly tag: "RUNNING" }>
  | (Omit<Extract<AutonomousRunnerState, { readonly tag: "RUNNING" }>, "lease"> & {
      readonly lease: Omit<ActiveRunLease, "leaseToken">;
    });

type SanitizedCoordinatorSnapshot = Omit<CoordinatorSnapshot, "runners"> & {
  readonly runners: ReadonlyArray<readonly [AutonomousRunnerKey, SanitizedAutonomousRunnerState]>;
};

export function sanitizeAutonomousStatusSnapshot(
  snap: CoordinatorSnapshot | null,
): SanitizedCoordinatorSnapshot | null {
  if (!snap) return null;

  return {
    ...snap,
    runners: snap.runners.map(([k, r]) => {
      if (r.tag !== "RUNNING") return [k, r] as const;

      const { leaseToken: _redacted, ...safeLease } = r.lease;

      return [k, { ...r, lease: safeLease }] as const;
    }),
  };
}
