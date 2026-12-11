import { Effect, Schema } from "effect";
import { CrawlCapture } from "./crawl-traffic-summary.ts";
import { CaptureFailed } from "./private-capture.ts";

const positive = Schema.Int.check(Schema.isGreaterThan(0));
const timestamp = positive.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const date = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const graphPages = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2048 }));
const utcDayMilliseconds = 86_400_000;
const host = "caltonautoparts.com";

const AcceptedRun = Schema.Struct({
  source: Schema.Literal("calton"),
  sourceRunId: Schema.NonEmptyString,
  runId: Schema.NonEmptyString,
  schedule: date,
  startedAt: timestamp,
  completedAt: timestamp,
  publishedAt: timestamp,
  status: Schema.Literal("success"),
  acceptance: Schema.Literal("accepted"),
  accepted: positive,
  pages: graphPages,
  cursorPhase: Schema.Literal("complete"),
  cursorPages: graphPages,
  cursorDay: Schema.Natural,
}).check(
  Schema.makeFilter(
    (run) =>
      run.completedAt >= run.startedAt &&
      run.publishedAt >= run.completedAt &&
      run.pages === run.cursorPages &&
      run.cursorDay === Math.floor(run.startedAt / utcDayMilliseconds) &&
      new Date(run.startedAt).toISOString().slice(0, 10) === run.schedule,
  ),
);

export const OrdinaryCaltonRuns = Schema.Struct({
  day: date,
  current: Schema.Tuple([AcceptedRun]),
  previous: Schema.Tuple([AcceptedRun]),
}).check(
  Schema.makeFilter(({ day, current, previous }) => {
    const [run] = current;
    const [predecessor] = previous;

    return (
      run.schedule === day &&
      predecessor.schedule < run.schedule &&
      predecessor.publishedAt < run.startedAt &&
      predecessor.sourceRunId !== run.sourceRunId
    );
  }),
);

export function caltonOrdinaryTally(
  ledger: typeof OrdinaryCaltonRuns.Type,
  capture: typeof CrawlCapture.Type,
) {
  return Effect.gen(function* () {
    const run = ledger.current[0];
    const predecessor = ledger.previous[0];
    const dayStart = Date.parse(ledger.day + "T00:00:00Z");
    const from = Date.parse(capture.from);
    const until = Date.parse(capture.until);

    if (
      capture.stack !== "vercel" ||
      !Number.isFinite(dayStart) ||
      !Number.isFinite(from) ||
      !Number.isFinite(until) ||
      from > dayStart ||
      until <= dayStart ||
      until <= from
    )
      return yield* new CaptureFailed({
        message:
          "Calton requires an ordinary Vercel archive covering the start of the schedule day.",
      });

    const ids = new Set<string>();

    const dispatchDays = new Map<
      number,
      {
        dispatched: number;
        http200: number;
        unanswered: number;
        otherResponses: number;
        yardAttributed: number;
      }
    >();

    let acceptedIntervalHttp200 = 0;

    for (const { uploadedAt, report } of capture.reports) {
      if (report.source !== "calton") continue;
      const uploaded = Date.parse(uploadedAt);

      if (
        report.stack !== "vercel" ||
        ids.has(report.id) ||
        !Number.isFinite(uploaded) ||
        uploaded < from ||
        uploaded >= until
      )
        return yield* new CaptureFailed({
          message:
            "Calton archive contains duplicate reports, foreign stack records or out-of-window uploads.",
        });
      ids.add(report.id);

      for (const row of report.rows) {
        if (
          row.host !== host ||
          row.transport !== "http" ||
          row.utcDay > Math.floor(uploaded / utcDayMilliseconds) ||
          (row.yard !== undefined && row.yard !== "elkridge")
        )
          return yield* new CaptureFailed({
            message: "Calton report contains an unexpected physical destination.",
          });

        if (row.outcome.kind === "cached")
          return yield* new CaptureFailed({
            message: "Calton reports a cached page under its full-read contract.",
          });

        const day = dispatchDays.get(row.utcDay) ?? {
          dispatched: 0,
          http200: 0,
          unanswered: 0,
          otherResponses: 0,
          yardAttributed: 0,
        };

        day.dispatched += row.count;

        if (row.yard) day.yardAttributed += row.count;

        if (row.outcome.kind === "unanswered") day.unanswered += row.count;
        else if (row.outcome.status === 200 && !row.outcome.challenge) {
          day.http200 += row.count;

          if (uploaded >= run.startedAt && uploaded <= run.completedAt)
            acceptedIntervalHttp200 += row.count;
        } else day.otherResponses += row.count;

        dispatchDays.set(row.utcDay, day);
      }
    }

    const captureCoversPublication = until > run.publishedAt;

    return {
      day: ledger.day,
      acceptedRun: {
        vehicles: run.accepted,
        pages: run.pages,
        completedAt: new Date(run.completedAt).toISOString(),
        publishedAt: new Date(run.publishedAt).toISOString(),
      },
      predecessor: {
        day: predecessor.schedule,
        vehicles: predecessor.accepted,
        pages: predecessor.pages,
      },
      reports: ids.size,
      dispatchDays: [...dispatchDays.entries()]
        .sort(([a], [b]) => a - b)
        .map(([day, counts]) => ({
          day: new Date(day * utcDayMilliseconds).toISOString().slice(0, 10),
          ...counts,
        })),
      acceptedIntervalHttp200,
      successfulReportShortfall: Math.max(0, run.pages - acceptedIntervalHttp200),
      successfulReportsAbovePages: Math.max(0, acceptedIntervalHttp200 - run.pages),
      captureCoversPublication,
      captureCoversDispatchDay: until >= dayStart + utcDayMilliseconds,
      winningStepsBound: false,
    };
  });
}
