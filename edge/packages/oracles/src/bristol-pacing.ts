import type { CrawlCapture } from "./crawl-traffic-summary.ts";

type Attempt = readonly [sentAt: number, finishedAt: number | null];

export function bristolPacing(capture: typeof CrawlCapture.Type) {
  const days = new Map<number, { untimed: number; attempts: Attempt[] }>();

  for (const { report } of capture.reports) {
    for (const row of report.rows) {
      if (row.host !== "alshnedauto.com" || row.outcome.kind === "cached") continue;
      const day = days.get(row.utcDay) ?? { untimed: 0, attempts: [] };
      days.set(row.utcDay, day);

      if (row.timing) day.attempts.push(row.timing);
      else day.untimed += row.count;
    }
  }

  return [...days.entries()]
    .sort(([a], [b]) => a - b)
    .map(([utcDay, day]) => {
      day.attempts.sort(([a], [b]) => a - b);
      let unfinished = 0;
      let previousEnd: number | null = null;
      let minimumGapMs: number | null = null;

      for (const [sentAt, finishedAt] of day.attempts) {
        if (previousEnd !== null) {
          const gap = sentAt - previousEnd;
          minimumGapMs = minimumGapMs === null ? gap : Math.min(minimumGapMs, gap);
        }

        if (finishedAt === null) unfinished++;
        previousEnd = finishedAt;
      }

      return {
        utcDay,
        observed: day.untimed + day.attempts.length,
        untimed: day.untimed,
        unfinished,
        minimumGapMs: day.untimed || unfinished ? null : minimumGapMs,
        uploadWindowIncludesUtcDay:
          Date.parse(capture.from) <= utcDay * 86_400_000 &&
          Date.parse(capture.until) >= (utcDay + 1) * 86_400_000,
      };
    });
}
