import { deriveSharedOriginGroupBySource } from "@junkyard-index/inventory/shared-upstream-servers";
import { activeIngestionSources, IngestionSource } from "@junkyard-index/inventory/source";
import type { IngestionSourceDay } from "./contracts.ts";

export const MAX_ATTEMPTS_PER_DAY = 3;
export const MAX_CHECKPOINT_ATTEMPTS_PER_DAY = 96;
export const STALE_AFTER_MS = 36 * 60 * 60 * 1000;

/**
 * Maximum interval a non-large batch may wait behind consecutive solo large
 * passes when healthy (non-cooldown) non-large sources are due, ensuring fast
 * daily small sources and multi-pass non-large crawls still finish daily even
 * when a giant stale large source leads the queue.
 */
export const NON_LARGE_RESERVE_INTERVAL_MS = 20 * 60 * 1000;

/**
 * Fresh (<=36h) active soft-deadline checkpoints drain ahead of untouched
 * fresh sources up to this attempt count (~2.5h of 15m ticks, covering 1h-3h
 * census lifetimes) before yielding to untouched fresh sources. Stale (>36h)
 * checkpoints never demote at this threshold so overdue crawls finish instead
 * of missing UTC midnight repeatedly.
 */
export const MARATHON_CHECKPOINT_ATTEMPTS = 10;
export const RETRY_DELAY_MS = 2 * 60 * 60 * 1000;
export const CHECKPOINT_RESUME_DELAY_MS = 15 * 1000;
export const CONTAINER_UNAVAILABLE_COOLDOWN_MS = 60 * 1000;
export const MAX_CONTAINER_UNAVAILABLE_DEFERRALS = 6;
export const STORAGE_UNAVAILABLE_COOLDOWN_MS = 60 * 1000;
export const MAX_STORAGE_UNAVAILABLE_DEFERRALS = 6;
export const MAX_CHECKPOINT_COOLDOWN_MS = 60 * 60 * 1000;
export const IN_FLIGHT_CONFLICT_WINDOW_MS = 20 * 60 * 1000;

/**
 * Age after which an unresolved in-flight attempt (`last_completed_at IS NULL`
 * and `last_error IS NULL`) is unambiguously dead and eligible for atomic
 * takeover. Strictly greater than both the enforced hard pass timeout (13m +
 * 30s cleanup) and Cloudflare's 15m wall-clock ceiling for cron / DO alarms,
 * and aligned with `IN_FLIGHT_CONFLICT_WINDOW_MS` so shared-origin group locks
 * and self-takeover release together.
 */
export const STALE_IN_FLIGHT_TAKEOVER_MS = 20 * 60 * 1000;
export const LARGE_IN_FLIGHT_WINDOW_MS = 12 * 60 * 1000;
export const CHECKPOINT_RESUME_ERROR = "Pass soft deadline reached; checkpoint saved for resume.";

/**
 * Sources that share an upstream origin/rate-limit backend across separate
 * container instances, derived from `@junkyard-index/inventory/shared-upstream-servers`
 * (the same canonical host/server registry used by `src/server/ingestion/shared-provider-host.ts`).
 * Sources in the same group must never run concurrently in different container
 * pool lanes or across overlapping cron ticks.
 */
const SHARED_ORIGIN_GROUP_BY_SOURCE: ReadonlyMap<IngestionSource, string> = (() => {
  const derived = new Map<IngestionSource, string>();

  for (const [source, group] of deriveSharedOriginGroupBySource()) {
    const matched = IngestionSource.literals.find((candidate) => candidate === source);

    if (!matched) {
      throw new Error(
        `Shared upstream server source "${source}" in group "${group}" is not a valid IngestionSource.`,
      );
    }

    derived.set(matched, group);
  }

  return derived;
})();

export function sharedOriginGroup(source: IngestionSource): string | null {
  return SHARED_ORIGIN_GROUP_BY_SOURCE.get(source) ?? null;
}

export type CheckpointCooldownKind = "refusal" | "transient";

export const CHECKPOINT_COOLDOWN_SQL_RE =
  "^Pass cooldown saved; checkpoint resumes after [0-9]+ ms( \\((transient|(container|storage) unavailable [0-9]+/[0-9]+)\\))?\\.$";

const CHECKPOINT_COOLDOWN_RE =
  /^Pass cooldown saved; checkpoint resumes after (\d+) ms(?: \((?:(transient)|container unavailable (\d+)\/(\d+)|storage unavailable (\d+)\/(\d+))\))?\.$/;

export function formatCheckpointCooldownError(
  retryAfterMs: number,
  kind: CheckpointCooldownKind = "refusal",
): string {
  const ms = Math.max(1, Math.ceil(retryAfterMs));

  return kind === "transient"
    ? `Pass cooldown saved; checkpoint resumes after ${ms} ms (transient).`
    : `Pass cooldown saved; checkpoint resumes after ${ms} ms.`;
}

export function formatContainerUnavailableCooldownError(
  deferral: number,
  retryAfterMs = CONTAINER_UNAVAILABLE_COOLDOWN_MS,
): string {
  return `Pass cooldown saved; checkpoint resumes after ${Math.max(1, Math.ceil(retryAfterMs))} ms (container unavailable ${Math.max(1, Math.floor(deferral))}/${MAX_CONTAINER_UNAVAILABLE_DEFERRALS}).`;
}

export function parseContainerUnavailableDeferrals(error: string | null): number {
  if (!error) return 0;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  if (!match?.[3]) return 0;
  const parsed = Number(match[3]);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function formatStorageUnavailableCooldownError(
  deferral: number,
  retryAfterMs = STORAGE_UNAVAILABLE_COOLDOWN_MS,
): string {
  return `Pass cooldown saved; checkpoint resumes after ${Math.max(1, Math.ceil(retryAfterMs))} ms (storage unavailable ${Math.max(1, Math.floor(deferral))}/${MAX_STORAGE_UNAVAILABLE_DEFERRALS}).`;
}

export function parseStorageUnavailableDeferrals(error: string | null): number {
  if (!error) return 0;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  if (!match?.[5]) return 0;
  const parsed = Number(match[5]);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function isStorageUnavailableCooldownError(error: string | null): boolean {
  return parseStorageUnavailableDeferrals(error) > 0;
}

function isContainerUnavailableCooldownError(error: string | null): boolean {
  return parseContainerUnavailableDeferrals(error) > 0;
}

function isTransientCooldownError(error: string | null): boolean {
  if (!error) return false;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  return match?.[2] === "transient";
}

function parseCheckpointCooldownMs(error: string | null): number | null {
  if (!error) return null;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  if (!match) return null;
  const parsed = Number(match[1]);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isRateLimitCooldownError(error: string | null): boolean {
  return (
    parseCheckpointCooldownMs(error) !== null &&
    !isContainerUnavailableCooldownError(error) &&
    !isStorageUnavailableCooldownError(error) &&
    !isTransientCooldownError(error)
  );
}

export function hasSavedCheckpointError(error: string | null): boolean {
  return (
    error === CHECKPOINT_RESUME_ERROR ||
    isRateLimitCooldownError(error) ||
    isTransientCooldownError(error) ||
    isStorageUnavailableCooldownError(error)
  );
}

export function isStaleInFlight(day: IngestionSourceDay, nowMs: number): boolean {
  return (
    day.lastStartedAt !== null &&
    day.lastCompletedAt === null &&
    day.lastError === null &&
    day.attempts < MAX_CHECKPOINT_ATTEMPTS_PER_DAY &&
    nowMs - day.lastStartedAt >= STALE_IN_FLIGHT_TAKEOVER_MS
  );
}

export function isCheckpointResumeError(error: string | null): boolean {
  return error === CHECKPOINT_RESUME_ERROR || parseCheckpointCooldownMs(error) !== null;
}

function isCheckpointResume(day: IngestionSourceDay): boolean {
  return isCheckpointResumeError(day.lastError);
}

function failedAttemptsOf(day: IngestionSourceDay): number {
  if (day.failedAttempts !== undefined) return day.failedAttempts;

  return isCheckpointResume(day) ? 0 : day.attempts;
}

function isExhausted(day: IngestionSourceDay): boolean {
  if (day.attempts >= MAX_CHECKPOINT_ATTEMPTS_PER_DAY) return true;

  if (isCheckpointResume(day)) return false;

  return failedAttemptsOf(day) >= MAX_ATTEMPTS_PER_DAY;
}

function sharedGroupCooldownCounts(
  days: readonly IngestionSourceDay[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();

  for (const day of days) {
    if (
      day.published ||
      day.validationRejected ||
      isExhausted(day) ||
      !isRateLimitCooldownError(day.lastError)
    )
      continue;
    const group = sharedOriginGroup(day.source);

    if (group !== null) counts.set(group, (counts.get(group) ?? 0) + 1);
  }

  return counts;
}

function retryAt(day: IngestionSourceDay, groupCooldownCount = 1): number {
  const cooldownMs = parseCheckpointCooldownMs(day.lastError);

  const effectiveGroupCount = isRateLimitCooldownError(day.lastError) ? groupCooldownCount : 1;

  const delay =
    cooldownMs !== null
      ? Math.min(
          MAX_CHECKPOINT_COOLDOWN_MS,
          Math.max(CHECKPOINT_RESUME_DELAY_MS, cooldownMs) *
            (effectiveGroupCount > 1 ? 2 ** Math.min(3, effectiveGroupCount - 1) : 1),
        )
      : day.lastError === CHECKPOINT_RESUME_ERROR
        ? CHECKPOINT_RESUME_DELAY_MS
        : RETRY_DELAY_MS;

  return Math.max(day.lastStartedAt ?? 0, day.lastCompletedAt ?? 0) + delay;
}

const waveSources: readonly IngestionSource[] = activeIngestionSources;

/**
 * Parses the `INGESTION_ENABLED_SOURCES` wave configuration:
 * - `"*"` or `"all"` enables all sources owned by the general scheduler.
 * - A comma-separated list enables only those validated source IDs (for zero-double-crawl wave handoff).
 * - Empty or unset enables nothing (safe default until enrolled).
 */
export function parseEnabledSources(raw: string | undefined): readonly IngestionSource[] {
  const trimmed = raw?.trim();

  if (!trimmed) return [];

  if (trimmed === "*" || trimmed.toLowerCase() === "all") return waveSources;

  const seen = new Set<IngestionSource>();
  const out: IngestionSource[] = [];

  for (const part of trimmed.split(",")) {
    const candidate = waveSources.find((source) => source === part.trim());

    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }

  return out;
}

export function selectPassSources(
  enabled: readonly IngestionSource[],
  requested?: readonly IngestionSource[],
): readonly IngestionSource[] | null {
  if (!requested) return enabled;

  if (requested.some((source) => !enabled.includes(source))) return null;

  return [...new Set(requested)];
}

export function dueSources(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly enabledSources: readonly IngestionSource[];
  readonly pausedSources: ReadonlySet<string>;
  readonly nowMs: number;
  readonly lastPublishedAt?: ReadonlyMap<IngestionSource, number> | undefined;
  readonly resumableSources?: ReadonlySet<IngestionSource> | undefined;
  readonly republish?: boolean | undefined;
}): readonly IngestionSource[] {
  const bySource = new Map(params.days.map((day) => [day.source, day]));
  const cooldownCounts = sharedGroupCooldownCounts(params.days);
  const activeSharedGroups = new Set<string>();

  for (const day of params.days) {
    if (day.validationRejected) continue;
    const group = sharedOriginGroup(day.source);

    if (group === null) continue;

    const inFlight =
      day.lastStartedAt !== null &&
      day.lastCompletedAt === null &&
      params.nowMs - day.lastStartedAt < IN_FLIGHT_CONFLICT_WINDOW_MS;

    const inCooldown =
      !day.published &&
      day.lastCompletedAt !== null &&
      !isExhausted(day) &&
      isRateLimitCooldownError(day.lastError) &&
      params.nowMs < retryAt(day, cooldownCounts.get(group) ?? 1);

    if (inFlight || inCooldown) activeSharedGroups.add(group);
  }

  const stalenessMsOf = (source: IngestionSource): number => {
    if (params.lastPublishedAt === undefined) return 0;
    const publishedAt = params.lastPublishedAt.get(source);

    return publishedAt === undefined ? Number.NEGATIVE_INFINITY : publishedAt;
  };

  const isStale = (source: IngestionSource): boolean => {
    if (params.lastPublishedAt === undefined) return false;
    const publishedAt = params.lastPublishedAt.get(source);

    return publishedAt === undefined || params.nowMs - publishedAt > STALE_AFTER_MS;
  };

  const hasSavedProgress = (
    source: IngestionSource,
    day: IngestionSourceDay | undefined,
  ): boolean => {
    if (day !== undefined && isStaleInFlight(day, params.nowMs)) return true;

    if (
      day?.lastError === CHECKPOINT_RESUME_ERROR ||
      isStorageUnavailableCooldownError(day?.lastError ?? null)
    )
      return true;

    return day === undefined && (params.resumableSources?.has(source) ?? false);
  };

  const isStarvedEarlyCooldown = (day: IngestionSourceDay | undefined): boolean => {
    if (
      !day ||
      (!isRateLimitCooldownError(day.lastError) && !isTransientCooldownError(day.lastError))
    )
      return false;

    if (day.attempts >= MARATHON_CHECKPOINT_ATTEMPTS) return false;

    const group = sharedOriginGroup(day.source);

    const groupCount =
      group !== null && isRateLimitCooldownError(day.lastError)
        ? (cooldownCounts.get(group) ?? 1)
        : 1;

    if (groupCount > 1) return false;

    return params.nowMs - retryAt(day, groupCount) >= RETRY_DELAY_MS;
  };

  // Freshness-first priority tiers:
  // 0: Stale (>36h / never published) with active saved progress (soft-deadline,
  //    resumable carryover, or transient timeout/5xx cooldown once its own wait elapses)
  // 1: Stale cold untouched (or chunk-1 container-unavailable deferral)
  // 2: Stale bounded failure retry (after RETRY_DELAY_MS backoff, < MAX_ATTEMPTS_PER_DAY)
  // 3: Stale early refusal cooldown (< MARATHON_CHECKPOINT_ATTEMPTS) once full refusal backoff elapses
  // 4: Fresh (<=36h) active saved progress (< MARATHON_CHECKPOINT_ATTEMPTS)
  // 5: Fresh cold untouched (or chunk-1 container-unavailable deferral)
  // 6: Fresh bounded failure retry
  // 7: Fresh starved early non-storm cooldown (single-peer, waited >= RETRY_DELAY_MS past retryAt)
  // 8: Fresh marathon soft-deadline checkpoint (>= MARATHON_CHECKPOINT_ATTEMPTS)
  // 9: Rate-limited refusal cooldown loops (including stale chronic refusal loops) and fresh cooldowns
  const priorityOf = (source: IngestionSource, day: IngestionSourceDay | undefined): number => {
    if (isStale(source)) {
      if (hasSavedProgress(source, day) || (day && isTransientCooldownError(day.lastError)))
        return 0;

      if (day && isRateLimitCooldownError(day.lastError)) {
        return day.attempts < MARATHON_CHECKPOINT_ATTEMPTS ? 3 : 9;
      }

      if (!day || isContainerUnavailableCooldownError(day.lastError)) return 1;

      return 2;
    }

    if (
      day &&
      (isRateLimitCooldownError(day.lastError) || isTransientCooldownError(day.lastError))
    ) {
      return isStarvedEarlyCooldown(day) ? 7 : 9;
    }

    if (hasSavedProgress(source, day)) {
      if (day !== undefined && day.attempts >= MARATHON_CHECKPOINT_ATTEMPTS) return 8;

      return 4;
    }

    if (!day || isContainerUnavailableCooldownError(day.lastError)) return 5;

    return 6;
  };

  return params.enabledSources
    .filter((source) => {
      if (params.pausedSources.has(source)) return false;
      const group = sharedOriginGroup(source);

      if (group !== null && activeSharedGroups.has(group)) return false;
      const day = bySource.get(source);

      if (!day) return true;

      if (params.republish && day.published) {
        return day.lastCompletedAt !== null || isStaleInFlight(day, params.nowMs);
      }

      if (day.published || day.validationRejected) return false;

      if (isStaleInFlight(day, params.nowMs)) return true;

      if (isExhausted(day)) return false;

      const groupCount = group !== null ? (cooldownCounts.get(group) ?? 1) : 1;

      return day.lastCompletedAt !== null && params.nowMs >= retryAt(day, groupCount);
    })
    .sort((left, right) => {
      const leftDay = bySource.get(left);
      const rightDay = bySource.get(right);
      const leftPrio = priorityOf(left, leftDay);
      const prioDiff = leftPrio - priorityOf(right, rightDay);

      if (prioDiff !== 0) return prioDiff;

      if (leftPrio === 3 || leftPrio === 7 || leftPrio === 9) {
        const staleBucketDiff = (isStale(left) ? 0 : 1) - (isStale(right) ? 0 : 1);

        if (staleBucketDiff !== 0) return staleBucketDiff;

        const completedDiff = (leftDay?.lastCompletedAt ?? 0) - (rightDay?.lastCompletedAt ?? 0);

        if (completedDiff !== 0) return completedDiff;

        return (leftDay?.attempts ?? 0) - (rightDay?.attempts ?? 0);
      }

      if (leftPrio === 8) {
        const completedDiff = (leftDay?.lastCompletedAt ?? 0) - (rightDay?.lastCompletedAt ?? 0);

        if (completedDiff !== 0) return completedDiff;

        return (leftDay?.attempts ?? 0) - (rightDay?.attempts ?? 0);
      }

      if (leftPrio === 2 || leftPrio === 6) {
        if (leftDay && rightDay) {
          const failedDiff = failedAttemptsOf(leftDay) - failedAttemptsOf(rightDay);

          if (failedDiff !== 0) return failedDiff;
        }

        const staleDiff = stalenessMsOf(left) - stalenessMsOf(right);

        if (staleDiff !== 0) return staleDiff;

        return (leftDay?.attempts ?? 0) - (rightDay?.attempts ?? 0);
      }

      if (leftPrio === 0) {
        const staleDiff = stalenessMsOf(left) - stalenessMsOf(right);

        if (staleDiff !== 0) return staleDiff;

        const attemptDiff = (rightDay?.attempts ?? 0) - (leftDay?.attempts ?? 0);

        if (attemptDiff !== 0) return attemptDiff;

        return (rightDay?.lastStartedAt ?? 0) - (leftDay?.lastStartedAt ?? 0);
      }

      if (leftPrio === 4) {
        const attemptDiff = (rightDay?.attempts ?? 0) - (leftDay?.attempts ?? 0);

        if (attemptDiff !== 0) return attemptDiff;

        const staleDiff = stalenessMsOf(left) - stalenessMsOf(right);

        if (staleDiff !== 0) return staleDiff;

        return (rightDay?.lastStartedAt ?? 0) - (leftDay?.lastStartedAt ?? 0);
      }

      const staleDiff = stalenessMsOf(left) - stalenessMsOf(right);

      if (staleDiff !== 0) return staleDiff;

      return (leftDay?.attempts ?? 0) - (rightDay?.attempts ?? 0);
    });
}

/**
 * True when any isolated large/multi-megabyte-checkpoint source is currently
 * running inside the 128 MiB Worker isolate. Overlapping 5m cron ticks yield
 * while this holds so concurrent passes cannot push the shared isolate over
 * Cloudflare's 128 MiB memory ceiling.
 */
export function hasActiveLargeSource(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly largeSources: ReadonlySet<IngestionSource>;
  readonly nowMs: number;
}): boolean {
  return params.days.some(
    (day) =>
      !day.validationRejected &&
      params.largeSources.has(day.source) &&
      day.lastStartedAt !== null &&
      day.lastCompletedAt === null &&
      params.nowMs - day.lastStartedAt < LARGE_IN_FLIGHT_WINDOW_MS,
  );
}

export function selectPassBatch(params: {
  readonly due: readonly IngestionSource[];
  readonly maxSources?: number | undefined;
  readonly largeSources: ReadonlySet<IngestionSource>;
  readonly explicitRequest?: boolean | undefined;
  readonly activeLargeInFlight?: boolean | undefined;
  readonly days?: readonly IngestionSourceDay[] | undefined;
  readonly nowMs?: number | undefined;
}): readonly IngestionSource[] {
  const limited =
    params.maxSources === undefined ? params.due : params.due.slice(0, params.maxSources);

  if (params.explicitRequest || limited.length === 0) return limited;

  if (params.activeLargeInFlight) return [];

  const first = limited[0];
  const nonLarge = params.due.filter((source) => !params.largeSources.has(source));

  // Isolate >=10k-vehicle sources in their own Worker invocation so concurrent
  // large censuses cannot exceed the 128 MiB Cloudflare Worker memory limit.
  // Periodically reserve a non-large batch tick when healthy (non-cooldown)
  // non-large sources have waited >= NON_LARGE_RESERVE_INTERVAL_MS so a giant
  // stale large crawl cannot starve daily small sources.
  if (first !== undefined && params.largeSources.has(first)) {
    let yieldToNonLarge = false;

    if (nonLarge.length > 0 && params.days !== undefined && params.nowMs !== undefined) {
      const bySource = new Map(params.days.map((day) => [day.source, day]));

      const hasHealthyNonLarge = nonLarge.some((source) => {
        const day = bySource.get(source);

        return !day || !isRateLimitCooldownError(day.lastError);
      });

      if (hasHealthyNonLarge) {
        let lastNonLargeStartMs: number | null = null;
        let firstLargeStartMs: number | null = null;

        for (const day of params.days) {
          if (day.lastStartedAt === null) continue;

          if (params.largeSources.has(day.source)) {
            if (firstLargeStartMs === null || day.lastStartedAt < firstLargeStartMs) {
              firstLargeStartMs = day.lastStartedAt;
            }
          } else if (lastNonLargeStartMs === null || day.lastStartedAt > lastNonLargeStartMs) {
            lastNonLargeStartMs = day.lastStartedAt;
          }
        }

        const referenceMs = lastNonLargeStartMs ?? firstLargeStartMs;

        if (referenceMs !== null && params.nowMs - referenceMs >= NON_LARGE_RESERVE_INTERVAL_MS) {
          yieldToNonLarge = true;
        }
      }
    }

    if (!yieldToNonLarge) return [first];
  }

  const seenGroups = new Set<string>();
  const batch: IngestionSource[] = [];

  for (const source of nonLarge) {
    const group = sharedOriginGroup(source);

    if (group !== null) {
      if (seenGroups.has(group)) continue;
      seenGroups.add(group);
    }

    batch.push(source);

    if (params.maxSources !== undefined && batch.length >= params.maxSources) break;
  }

  return batch;
}

/**
 * Partition a pass batch across container pool lanes while keeping sources
 * that share an upstream origin backend in the same lane so they run
 * serially instead of tripping shared rate limits across containers.
 */
export function partitionPassLanes(
  batch: readonly IngestionSource[],
  concurrency: number,
): readonly (readonly IngestionSource[])[] {
  const laneCount = Math.max(1, Math.floor(concurrency));
  const lanes: IngestionSource[][] = Array.from({ length: laneCount }, () => []);
  const groupLane = new Map<string, number>();

  for (const source of batch) {
    const group = sharedOriginGroup(source);
    let targetLane = group !== null ? groupLane.get(group) : undefined;

    if (targetLane === undefined) {
      targetLane = 0;

      for (let index = 1; index < lanes.length; index += 1) {
        if ((lanes[index]?.length ?? 0) < (lanes[targetLane]?.length ?? 0)) targetLane = index;
      }

      if (group !== null) groupLane.set(group, targetLane);
    }

    lanes[targetLane]?.push(source);
  }

  return lanes;
}

/**
 * Partition a pass batch into separate container lanes (bounded by
 * `containerConcurrency` to keep container spend inside the included tier)
 * and pure-HTTP Worker lanes (bounded by `httpConcurrency` at zero container
 * cost) so slow Container crawls (`allied`, `vanderhaags`, `northwest`) never
 * block fast pure-HTTP sources (`pontiac`, `chesterfield`, `harrys`, etc.).
 * Shared-origin conflict groups still stay serialized in a single lane.
 */
export interface PassExecutionLane {
  readonly kind: "container" | "http";
  readonly slotName: string;
  readonly sources: readonly IngestionSource[];
}

export function partitionPassExecutions(params: {
  readonly batch: readonly IngestionSource[];
  readonly isHttpSource: (source: IngestionSource) => boolean;
  readonly isSoloLarge: boolean;
  readonly containerConcurrency: number;
  readonly httpConcurrency: number;
}): readonly PassExecutionLane[] {
  const containerGroups = new Set<string>();

  for (const source of params.batch) {
    if (!params.isHttpSource(source)) {
      const group = sharedOriginGroup(source);

      if (group !== null) containerGroups.add(group);
    }
  }

  const containerSources: IngestionSource[] = [];
  const httpSources: IngestionSource[] = [];

  for (const source of params.batch) {
    const group = sharedOriginGroup(source);

    if (params.isHttpSource(source) && (group === null || !containerGroups.has(group)))
      httpSources.push(source);
    else containerSources.push(source);
  }

  const out: PassExecutionLane[] = [];

  if (containerSources.length > 0) {
    const lanes = partitionPassLanes(
      containerSources,
      params.isSoloLarge ? 1 : params.containerConcurrency,
    );

    for (const [index, sources] of lanes.entries()) {
      if (sources.length === 0) continue;
      out.push({
        kind: "container",
        slotName: params.isSoloLarge ? "pool-large" : `pool-${index}`,
        sources,
      });
    }
  }

  if (httpSources.length > 0) {
    const lanes = partitionPassLanes(httpSources, params.httpConcurrency);

    for (const [index, sources] of lanes.entries()) {
      if (sources.length === 0) continue;
      out.push({
        kind: "http",
        slotName: `http-${index}`,
        sources,
      });
    }
  }

  return out;
}

export function nextRetryAt(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly enabledSources: readonly IngestionSource[];
  readonly pausedSources: ReadonlySet<string>;
}): number | null {
  const bySource = new Map(params.days.map((day) => [day.source, day]));
  const cooldownCounts = sharedGroupCooldownCounts(params.days);
  const times: number[] = [];

  for (const source of params.enabledSources) {
    if (params.pausedSources.has(source)) continue;
    const day = bySource.get(source);

    if (
      day &&
      !day.published &&
      !day.validationRejected &&
      !isExhausted(day) &&
      day.lastCompletedAt !== null
    ) {
      const group = sharedOriginGroup(source);
      const groupCount = group !== null ? (cooldownCounts.get(group) ?? 1) : 1;

      times.push(retryAt(day, groupCount));
    }
  }

  return times.length === 0 ? null : Math.min(...times);
}

export function passComplete(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly enabledSources: readonly IngestionSource[];
  readonly pausedSources: ReadonlySet<string>;
}): boolean {
  const bySource = new Map(params.days.map((day) => [day.source, day]));

  const active = params.enabledSources.filter((source) => !params.pausedSources.has(source));

  return (
    active.length > 0 &&
    active.every((source) => {
      const day = bySource.get(source);

      return (
        day !== undefined &&
        (day.published ||
          day.validationRejected ||
          (day.lastCompletedAt !== null && isExhausted(day)))
      );
    })
  );
}
