import { activeIngestionSources, type IngestionSource } from "@junkyard-index/inventory/source";
import type { IngestionSourceDay } from "./contracts.ts";

export const MAX_ATTEMPTS_PER_DAY = 3;
export const MAX_CHECKPOINT_ATTEMPTS_PER_DAY = 24;
export const RETRY_DELAY_MS = 2 * 60 * 60 * 1000;
export const CHECKPOINT_RESUME_DELAY_MS = 60 * 1000;
export const CHECKPOINT_RESUME_ERROR = "Pass soft deadline reached; checkpoint saved for resume.";

const CHECKPOINT_COOLDOWN_RE = /^Pass cooldown saved; checkpoint resumes after (\d+) ms\.$/;

export function formatCheckpointCooldownError(retryAfterMs: number): string {
  return `Pass cooldown saved; checkpoint resumes after ${Math.max(1, Math.ceil(retryAfterMs))} ms.`;
}

function parseCheckpointCooldownMs(error: string | null): number | null {
  if (!error) return null;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  if (!match) return null;
  const parsed = Number(match[1]);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isCheckpointResume(day: IngestionSourceDay): boolean {
  return (
    day.lastError === CHECKPOINT_RESUME_ERROR || parseCheckpointCooldownMs(day.lastError) !== null
  );
}

function retryAt(day: IngestionSourceDay): number {
  const cooldownMs = parseCheckpointCooldownMs(day.lastError);

  const delay =
    cooldownMs !== null
      ? Math.max(CHECKPOINT_RESUME_DELAY_MS, cooldownMs)
      : day.lastError === CHECKPOINT_RESUME_ERROR
        ? CHECKPOINT_RESUME_DELAY_MS
        : RETRY_DELAY_MS;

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
    if (day && isCheckpointResume(day)) return 0;

    return day ? 2 : 1;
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

      if (leftDay && rightDay && isCheckpointResume(leftDay) && isCheckpointResume(rightDay)) {
        const attemptDiff = rightDay.attempts - leftDay.attempts;

        if (attemptDiff !== 0) return attemptDiff;

        return (rightDay.lastStartedAt ?? 0) - (leftDay.lastStartedAt ?? 0);
      }

      return (leftDay?.attempts ?? 0) - (rightDay?.attempts ?? 0);
    });
}

export function selectPassBatch(params: {
  readonly due: readonly IngestionSource[];
  readonly maxSources?: number | undefined;
  readonly largeSources: ReadonlySet<IngestionSource>;
  readonly explicitRequest?: boolean | undefined;
}): readonly IngestionSource[] {
  const limited =
    params.maxSources === undefined ? params.due : params.due.slice(0, params.maxSources);

  if (params.explicitRequest || limited.length === 0) return limited;

  const first = limited[0];

  // Isolate >=10k-vehicle sources in their own Worker invocation so concurrent
  // large censuses cannot exceed the 128 MiB Cloudflare Worker memory limit,
  // while never letting a lower-priority large source jump ahead of an active
  // checkpoint at the head of the queue.
  if (first !== undefined && params.largeSources.has(first)) return [first];

  const nonLarge = params.due.filter((source) => !params.largeSources.has(source));

  return params.maxSources === undefined ? nonLarge : nonLarge.slice(0, params.maxSources);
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
