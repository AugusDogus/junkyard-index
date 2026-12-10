import { Schema } from "effect";
import type { CrawlReport } from "@junkyard-index/crawl-evidence";

// Keys are SHA-256 digests of exact GET URLs. An empty location list identifies
// a verified directory request. Unknown targets keep their host charge.
export const Row52Targets = Schema.Record(
  Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  Schema.Array(Schema.String.check(Schema.isPattern(/^[1-9]\d{0,9}$/u))).check(
    Schema.isMaxLength(19),
    Schema.isUnique(),
  ),
);

type Day = {
  utcDay: number;
  hostDispatches: number;
  directoryDispatches: number;
  groupedDispatches: number;
  unknownDispatches: number;
  byLocation: Record<string, number>;
};

export function row52DispatchDays(
  reports: readonly { report: typeof CrawlReport.Type }[],
  targets: typeof Row52Targets.Type,
) {
  const days = new Map<number, Day>();

  for (const { report } of reports) {
    for (const row of report.rows) {
      if (row.host !== "api.row52.com" || row.outcome.kind === "cached") continue;

      const day: Day = days.get(row.utcDay) ?? {
        utcDay: row.utcDay,
        hostDispatches: 0,
        directoryDispatches: 0,
        groupedDispatches: 0,
        unknownDispatches: 0,
        byLocation: {},
      };

      days.set(row.utcDay, day);
      day.hostDispatches += row.count;
      const yards = row.row52TargetSha256 && targets[row.row52TargetSha256];

      if (!yards) day.unknownDispatches += row.count;
      else if (yards.length === 0) day.directoryDispatches += row.count;
      else {
        day.groupedDispatches += row.count;

        for (const yard of yards) day.byLocation[yard] = (day.byLocation[yard] ?? 0) + row.count;
      }
    }
  }

  return [...days.values()].sort((a, b) => a.utcDay - b.utcDay);
}
