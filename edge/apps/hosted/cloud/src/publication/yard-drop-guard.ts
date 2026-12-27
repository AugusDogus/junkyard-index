const DAY_MS = 86_400_000;
const MAX_DROP_PERCENT = 60;

export const YARD_DROP_GUARD_MIN_PRIOR = 50;
export const YARD_DROP_GUARD_LARGE_CONFIRM_DAYS = 3;
export const YARD_DROP_GUARD_SMALL_CONFIRM_DAYS = 2;
export const YARD_DROP_GUARD_CONFIRM_WINDOW_DAYS = 7;

function maxDropPercentForDays(daysSinceLastPublish: number | null | undefined): number {
  if (daysSinceLastPublish == null || !Number.isFinite(daysSinceLastPublish)) {
    return MAX_DROP_PERCENT;
  }

  const days = Math.max(1, Math.round(daysSinceLastPublish));

  return Math.min(MAX_DROP_PERCENT, 20 + 5 * (days - 1));
}

/** Threshold by days since the yard's last accepted publish (20% at 1d, +5%/day up to 60%;
 * falls back to 60% when no prior publish timestamp is available). */
export function yardDropGuardThreshold(
  nowMs: number,
  lastPublishedAtMs: number | null | undefined,
) {
  const valid =
    lastPublishedAtMs != null &&
    Number.isFinite(nowMs) &&
    Number.isFinite(lastPublishedAtMs) &&
    lastPublishedAtMs > 0;

  const daysSinceLastPublish = valid
    ? Math.max(1, Math.round((nowMs - lastPublishedAtMs) / DAY_MS))
    : null;

  const maxDropPercent = maxDropPercentForDays(daysSinceLastPublish);

  return { daysSinceLastPublish, maxDropPercent, maxDropRatio: maxDropPercent / 100 };
}

export function isYardDropTriggered(
  priorAccepted: number,
  observedCount: number,
  daysSinceLastPublish?: number | null,
): boolean {
  if (priorAccepted <= 0) return false;

  if (observedCount === 0) return true;

  if (priorAccepted < YARD_DROP_GUARD_MIN_PRIOR) return false;

  return (
    (priorAccepted - observedCount) * 100 >
    priorAccepted * maxDropPercentForDays(daysSinceLastPublish)
  );
}
