import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { OrdinaryCaltonRuns, caltonOrdinaryTally } from "./calton-ordinary.ts";
import type { CrawlCapture } from "./crawl-traffic-summary.ts";

const day = "2026-12-01";
const nextDay = "2026-12-02";
const start = Date.parse("2026-12-01T23:50:00Z");

const accepted = {
  source: "calton",
  sourceRunId: "source-run",
  runId: "run",
  schedule: day,
  startedAt: start,
  completedAt: start + 20 * 60000,
  publishedAt: start + 22 * 60000,
  status: "success",
  acceptance: "accepted",
  accepted: 12622,
  pages: 679,
  cursorPhase: "complete",
  cursorPages: 679,
  cursorDay: 20788,
} as const;

const previous = {
  ...accepted,
  sourceRunId: "previous-source-run",
  runId: "previous-run",
  schedule: "2026-11-30",
  startedAt: start - 86400000,
  completedAt: start - 86400000 + 60000,
  publishedAt: start - 86400000 + 120000,
  cursorDay: 20787,
};

const ledger = Schema.decodeUnknownSync(OrdinaryCaltonRuns)({
  day,
  current: [accepted],
  previous: [previous],
});

const capture = {
  stack: "vercel",
  from: day + "T00:00:00Z",
  until: nextDay + "T00:08:00Z",
  reports: [
    {
      uploadedAt: day + "T23:58:00Z",
      etag: "etag",
      report: {
        id: "d7e37cb7-eacc-4075-855a-0f9efac7b7f8",
        stack: "vercel",
        source: "calton",
        rows: [
          {
            utcDay: 20788,
            host: "caltonautoparts.com",
            transport: "http",
            outcome: { kind: "response", status: 200, challenge: false },
            count: 600,
          },
          {
            utcDay: 20788,
            host: "caltonautoparts.com",
            transport: "http",
            outcome: { kind: "unanswered" },
            count: 1,
          },
        ],
      },
    },
    {
      uploadedAt: nextDay + "T00:03:00Z",
      etag: "etag-2",
      report: {
        id: "d7e37cb7-eacc-4075-855a-0f9efac7b7f9",
        stack: "vercel",
        source: "calton",
        rows: [
          {
            utcDay: 20789,
            host: "caltonautoparts.com",
            transport: "http",
            outcome: { kind: "response", status: 200, challenge: false },
            count: 60,
          },
        ],
      },
    },
  ],
} satisfies typeof CrawlCapture.Type;

test("counts dispatches by physical day and preserves an accepted predecessor on a truncated run", () => {
  const result = Effect.runSync(caltonOrdinaryTally(ledger, capture));

  expect(result.predecessor).toEqual({ day: "2026-11-30", vehicles: 12622, pages: 679 });
  expect(result.dispatchDays.map(({ day, dispatched }) => [day, dispatched])).toEqual([
    [day, 601],
    [nextDay, 60],
  ]);
  expect(result.captureCoversPublication).toBe(false);
  expect(result.winningStepsBound).toBe(false);
  expect(result.successfulReportShortfall).toBe(19);
});

test("rejects a repeated physical report and an unaccepted predecessor", () => {
  const result = Effect.runSyncExit(
    caltonOrdinaryTally(ledger, {
      ...capture,
      reports: [...capture.reports, ...capture.reports],
    }),
  );

  expect(result._tag).toBe("Failure");
  expect(() =>
    Schema.decodeUnknownSync(OrdinaryCaltonRuns)({
      day,
      current: [accepted],
      previous: [{ ...previous, acceptance: "pending" }],
    }),
  ).toThrow();
});
