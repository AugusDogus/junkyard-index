import type { DurableIngestionSource } from "./durable-source";

/** One source's ingestion attempts on the current ingestion day. */
export interface IngestionSourceDay {
  source: string;
  /** An accepted snapshot of this source reached search today. */
  published: boolean;
  attempts: number;
  lastStartedAt: number | null;
  lastCompletedAt: number | null;
  validationRejected: boolean;
}

const MAX_ATTEMPTS_PER_DAY = 3;
/** The wait after a source's first failed attempt of the day. */
const RETRY_DELAY_MS = 2 * 60 * 60 * 1000;

/** The wait after `attempts` attempts: 2 hours, then 4 before the last. A
 * provider outage fails each attempt within minutes, so even waits spent all
 * three within about 4.5 hours (URG's AWS balancer, Dec 1: 503 from 07:33
 * to about 11:40 UTC, last attempt 11:35). */
function retryDelayMs(attempts: number): number {
  return RETRY_DELAY_MS * 2 ** Math.max(0, attempts - 1);
}

function retryAt(day: IngestionSourceDay): number {
  return (
    Math.max(day.lastStartedAt ?? 0, day.lastCompletedAt ?? 0) +
    retryDelayMs(day.attempts)
  );
}

// Each source runs as its own job: a failing source retries a few times a
// day without recrawling the others, and stops for the day after its last
// attempt.
export const IngestionSchedule = {
  maxAttemptsPerDay: MAX_ATTEMPTS_PER_DAY,
  /** The wait after a first failed attempt; later waits double. */
  retryDelayMs: RETRY_DELAY_MS,
  retryDelayAfter: retryDelayMs,

  /**
   * Enabled sources to start now: those that have not published today, have
   * attempts left, and are past their retry delay. Callers skip sources that
   * already have an active run.
   */
  dueSources(params: {
    days: readonly IngestionSourceDay[];
    enabledSources: readonly DurableIngestionSource[];
    now: Date;
  }): DurableIngestionSource[] {
    const daysBySource = new Map(params.days.map((day) => [day.source, day]));
    return params.enabledSources.filter((source) => {
      const day = daysBySource.get(source);
      if (!day) return true;
      if (
        day.published ||
        day.validationRejected ||
        day.attempts >= MAX_ATTEMPTS_PER_DAY
      )
        return false;
      return params.now.getTime() >= retryAt(day);
    });
  },

  /** When the earliest waiting source's retry delay ends, if any is waiting. */
  nextRetryAt(params: {
    days: readonly IngestionSourceDay[];
    enabledSources: readonly DurableIngestionSource[];
  }): number | null {
    const daysBySource = new Map(params.days.map((day) => [day.source, day]));
    const retryTimes = params.enabledSources.flatMap((source) => {
      const day = daysBySource.get(source);
      return day &&
        !day.published &&
        !day.validationRejected &&
        day.attempts < MAX_ATTEMPTS_PER_DAY &&
        (day.lastStartedAt !== null || day.lastCompletedAt !== null)
        ? [retryAt(day)]
        : [];
    });
    return retryTimes.length === 0 ? null : Math.min(...retryTimes);
  },

  /**
   * Whether today's pass is over: every enabled source has published or used
   * its attempts. A source waiting out a retry delay keeps the pass open.
   */
  passComplete(params: {
    days: readonly IngestionSourceDay[];
    enabledSources: readonly DurableIngestionSource[];
  }): boolean {
    const daysBySource = new Map(params.days.map((day) => [day.source, day]));
    return params.enabledSources.every((source) => {
      const day = daysBySource.get(source);
      return (
        day !== undefined &&
        (day.published ||
          day.validationRejected ||
          day.attempts >= MAX_ATTEMPTS_PER_DAY)
      );
    });
  },
} as const;
