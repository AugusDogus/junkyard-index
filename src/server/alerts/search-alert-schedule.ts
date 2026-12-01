import { IngestionDay } from "~/server/ingestion/ingestion-day";

// 18:00 UTC. Most passes finish by 16:00 UTC. A source that fails twice
// waits 4 hours before its third attempt (IngestionSchedule), which can keep
// the pass open past 18:00; the deadline keeps that source from holding back
// everyone's alerts, and what it publishes later reaches the next day's
// digest.
const DEADLINE_OFFSET_MS = 11 * 60 * 60 * 1000;

/** When the daily saved-search alert check is due and when it is stuck. */
export const SearchAlertSchedule = {
  /**
   * A running check that has not progressed for this long is treated as
   * failed or stuck, so delivery stops holding earlier intents for it. A
   * batch normally takes seconds.
   */
  staleAfterMs: 60 * 60 * 1000,

  /** Whether the day's alert deadline has passed, so the check must run. */
  isPastDeadline(now: Date): boolean {
    return (
      now.getTime() >= IngestionDay.start(now).getTime() + DEADLINE_OFFSET_MS
    );
  },

  /**
   * Whether a day with no check yet stops holding earlier intents: the
   * deadline cron opens the check's row within its first hourly run, so a row
   * still missing a stale interval later means checks cannot start at all.
   */
  isPastMissingCheckGrace(now: Date): boolean {
    return (
      now.getTime() >= SearchAlertSchedule.missingCheckGraceAt(now).getTime()
    );
  },

  /** When a day with no check stops holding earlier intents. */
  missingCheckGraceAt(now: Date): Date {
    return new Date(
      IngestionDay.start(now).getTime() +
        DEADLINE_OFFSET_MS +
        SearchAlertSchedule.staleAfterMs,
    );
  },
} as const;
