import { activeIngestionSources, type IngestionSource } from "@junkyard-index/inventory/source";
import type { IngestionSourceDay } from "./contracts.ts";

export const MAX_ATTEMPTS_PER_DAY = 3;
export const MAX_CHECKPOINT_ATTEMPTS_PER_DAY = 24;
export const RETRY_DELAY_MS = 2 * 60 * 60 * 1000;
export const CHECKPOINT_RESUME_DELAY_MS = 60 * 1000;
export const CHECKPOINT_RESUME_ERROR = "Pass soft deadline reached; checkpoint saved for resume.";

function isCheckpointResume(day: IngestionSourceDay): boolean {
  return day.lastError === CHECKPOINT_RESUME_ERROR;
}

function retryAt(day: IngestionSourceDay): number {
  const delay = isCheckpointResume(day) ? CHECKPOINT_RESUME_DELAY_MS : RETRY_DELAY_MS;

  return Math.max(day.lastStartedAt ?? 0, day.lastCompletedAt ?? 0) + delay;
}

function maxAttemptsFor(day: IngestionSourceDay): number {
  return isCheckpointResume(day) ? MAX_CHECKPOINT_ATTEMPTS_PER_DAY : MAX_ATTEMPTS_PER_DAY;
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
}): readonly IngestionSource[] {
  const bySource = new Map(params.days.map((day) => [day.source, day]));

  const priorityOf = (day: IngestionSourceDay | undefined): number => {
    if (!day) return 0;

    return isCheckpointResume(day) ? 1 : 2;
  };

  return params.enabledSources
    .filter((source) => {
      if (params.pausedSources.has(source)) return false;
      const day = bySource.get(source);

      if (!day) return true;

      if (day.published || day.validationRejected || day.attempts >= maxAttemptsFor(day))
        return false;

      return day.lastCompletedAt !== null && params.nowMs >= retryAt(day);
    })
    .sort((left, right) => {
      const leftDay = bySource.get(left);
      const rightDay = bySource.get(right);
      const prioDiff = priorityOf(leftDay) - priorityOf(rightDay);

      if (prioDiff !== 0) return prioDiff;

      if (leftDay && rightDay && isCheckpointResume(leftDay) && isCheckpointResume(rightDay))
        return rightDay.attempts - leftDay.attempts;

      return (leftDay?.attempts ?? 0) - (rightDay?.attempts ?? 0);
    });
}

export function nextRetryAt(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly enabledSources: readonly IngestionSource[];
  readonly pausedSources: ReadonlySet<string>;
}): number | null {
  const bySource = new Map(params.days.map((day) => [day.source, day]));
  const times: number[] = [];

  for (const source of params.enabledSources) {
    if (params.pausedSources.has(source)) continue;
    const day = bySource.get(source);

    if (
      day &&
      !day.published &&
      !day.validationRejected &&
      day.attempts < maxAttemptsFor(day) &&
      day.lastCompletedAt !== null
    )
      times.push(retryAt(day));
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
          (day.lastCompletedAt !== null && day.attempts >= maxAttemptsFor(day)))
      );
    })
  );
}
