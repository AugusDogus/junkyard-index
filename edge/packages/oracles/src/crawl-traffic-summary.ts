import { bristolPacing } from "./bristol-pacing.ts";
import { CrawlReport } from "@junkyard-index/crawl-evidence";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

export const CrawlCapture = Schema.Struct({
  stack: Schema.Literals(["vercel", "cloudflare"]),
  from: Schema.String,
  until: Schema.String,
  reports: Schema.Array(
    Schema.Struct({ uploadedAt: Schema.String, etag: Schema.NonEmptyString, report: CrawlReport }),
  ),
});

const counts = () => ({
  dispatched: 0,
  cached: 0,
  unanswered: 0,
  forbidden: 0,
  rateLimited: 0,
  challenged: 0,
  withoutYard: 0,
  browserDispatches: 0,
});

type Counts = ReturnType<typeof counts>;

type Row = (typeof CrawlReport.Type.rows)[number];

function record(tally: Counts, row: Row) {
  if (row.outcome.kind === "cached") {
    tally.cached += row.count;

    return;
  }

  tally.dispatched += row.count;

  if (row.yard === undefined) tally.withoutYard += row.count;

  if (row.transport === "browser") tally.browserDispatches += row.count;

  if (row.outcome.kind === "unanswered") tally.unanswered += row.count;
  else {
    if (row.outcome.status === 403) tally.forbidden += row.count;

    if (row.outcome.status === 429) tally.rateLimited += row.count;

    if (row.outcome.challenge) tally.challenged += row.count;
  }
}

export const summarizeTraffic = Effect.fnUntraced(function* (capture: typeof CrawlCapture.Type) {
  const totals = counts();
  const hostDays = new Map<string, Counts & { utcDay: number; host: string }>();

  const sourceDays = new Map<
    string,
    Counts & { utcDay: number; source: string; host: string; yard: string | null }
  >();

  const ids = new Set<string>();
  const sources = new Set<string>();
  const hosts = new Set<string>();

  for (const { report } of capture.reports) {
    const id = JSON.stringify([report.source, report.id]);

    if (report.stack !== capture.stack)
      return yield* new CaptureFailed({
        message: `Expected ${capture.stack}, found ${report.stack} in report ${id}. Verify the capture prefix.`,
      });

    if (ids.has(id))
      return yield* new CaptureFailed({
        message: `Duplicate crawl report ${id}. Repeat the verified R2 capture before counting requests.`,
      });
    ids.add(id);
    sources.add(report.source);

    for (const row of report.rows) {
      const { utcDay, host } = row;
      hosts.add(host);
      const hostKey = JSON.stringify([utcDay, host]);
      const hostDay = hostDays.get(hostKey) ?? { utcDay, host, ...counts() };
      hostDays.set(hostKey, hostDay);
      const yard = row.yard ?? null;
      const key = JSON.stringify([utcDay, report.source, host, yard]);

      const sourceDay = sourceDays.get(key) ?? {
        utcDay,
        source: report.source,
        host,
        yard,
        ...counts(),
      };

      sourceDays.set(key, sourceDay);
      record(hostDay, row);
      record(sourceDay, row);
      record(totals, row);
    }
  }

  return {
    stack: capture.stack,
    from: capture.from,
    until: capture.until,
    reports: ids.size,
    sources: sources.size,
    bristolPacing: bristolPacing(capture),
    hosts: hosts.size,
    totals,
    hostDays: [...hostDays.values()],
    sourceHostYardDays: [...sourceDays.values()],
  };
});
