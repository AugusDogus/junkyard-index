import { activeIngestionSources, IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";
import type { IngestionSourceDay } from "./contracts.ts";

export const MAX_ATTEMPTS_PER_DAY = 3;
export const RETRY_DELAY_MS = 2 * 60 * 60 * 1000;

const isSource = Schema.is(IngestionSource);

function retryAt(day: IngestionSourceDay): number {
  return Math.max(day.lastStartedAt ?? 0, day.lastCompletedAt ?? 0) + RETRY_DELAY_MS;
}

/**
 * Parses the `INGESTION_ENABLED_SOURCES` wave configuration:
 * - `"*"` or `"all"` enables all 92 active sources.
 * - A comma-separated list enables only those validated source IDs (for zero-double-crawl wave handoff).
 * - Empty or unset enables nothing (safe default until enrolled).
 */
export function parseEnabledSources(raw: string | undefined): readonly IngestionSource[] {
  const trimmed = raw?.trim();

  if (!trimmed) return [];

  if (trimmed === "*" || trimmed.toLowerCase() === "all") return activeIngestionSources;

  const seen = new Set<IngestionSource>();
  const out: IngestionSource[] = [];

  for (const part of trimmed.split(",")) {
    const candidate = part.trim();

    if (isSource(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }

  return out;
}

export function dueSources(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly enabledSources: readonly IngestionSource[];
  readonly pausedSources: ReadonlySet<string>;
  readonly nowMs: number;
}): readonly IngestionSource[] {
  const bySource = new Map(params.days.map((day) => [day.source, day]));

  return params.enabledSources.filter((source) => {
    if (params.pausedSources.has(source)) return false;
    const day = bySource.get(source);

    if (!day) return true;

    if (day.published || day.validationRejected || day.attempts >= MAX_ATTEMPTS_PER_DAY)
      return false;

    return params.nowMs >= retryAt(day);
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
      day.attempts < MAX_ATTEMPTS_PER_DAY &&
      (day.lastStartedAt !== null || day.lastCompletedAt !== null)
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

  return params.enabledSources.every((source) => {
    if (params.pausedSources.has(source)) return true;
    const day = bySource.get(source);

    return (
      day !== undefined &&
      (day.published || day.validationRejected || day.attempts >= MAX_ATTEMPTS_PER_DAY)
    );
  });
}
