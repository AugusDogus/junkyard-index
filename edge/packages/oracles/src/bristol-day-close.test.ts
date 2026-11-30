import { expect, test } from "bun:test";
import { Effect } from "effect";
import { BristolDayEvidence, chunkName, dayMs, deliveryHorizonMs } from "./bristol-day-evidence.ts";
import { closeBristolDay } from "./bristol-day-close.ts";
import { CrawlCapture } from "./crawl-traffic-summary.ts";

type Day = typeof BristolDayEvidence.Type;

type Raw = typeof CrawlCapture.Type;

const date = "2026-12-01",
  start = Date.parse(date + "T00:00:00Z"),
  utcDay = start / dayMs,
  logUntil = start + dayMs + deliveryHorizonMs;

const workflow = "wrun_example",
  runId = "run",
  deploymentId = "dpl_example",
  stepId = "step_1";

const event = (eventType: string, time: number, step: boolean) => ({
  runId: workflow,
  eventId: eventType,
  eventType,
  correlationId: step ? stepId : null,
  deploymentId,
  stepName: step ? chunkName : null,
  createdAt: new Date(time).toISOString(),
});

const events = [
  event("run_created", start + 100, false),
  event("step_created", start + 1000, true),
  event("step_started", start + 1000, true),
  event("step_completed", start + 10000, true),
  event("run_completed", start + 15000, false),
];

const run = {
  sourceRunId: "run:alshned",
  runId,
  workflow,
  startedAt: start + 500,
  completedAt: start + 12000,
  publishedAt: start + 13000,
  status: "success",
  acceptance: "accepted",
  pages: 2,
  vehicles: 1,
};

const day: Day = {
  day: date,
  logUntil,
  capturedAt: logUntil,
  failedReportIds: [],
  runs: [{ run, events }],
};

const row = (t: number): Raw["reports"][number]["report"]["rows"][number] => ({
  host: "alshnedauto.com",
  yard: "bristol",
  utcDay,
  count: 1,
  transport: "http",
  outcome: { kind: "response", status: 200, challenge: false },
  timing: [start + t, start + t + 100],
});

const report = {
  id: "00000000-0000-4000-8000-000000000001",
  stack: "vercel",
  source: "alshned",
  rows: [row(2000), row(5000)],
} as const;

const object = { uploadedAt: new Date(start + 9000).toISOString(), etag: "test", report };

const raw: Raw = {
  stack: "vercel",
  from: new Date(start).toISOString(),
  until: new Date(logUntil).toISOString(),
  reports: [object],
};

const judge = (ledger: Day = day, capture: Raw = raw, deploy = deploymentId) =>
  Effect.runPromise(closeBristolDay(ledger, capture, new Set([deploy])));

test("matches the physical sends to one successful Vercel chunk and its independently published page total", async () => {
  expect((await judge({ ...day, failedReportIds: [report.id] })).limits).toEqual({
    hostCeiling: 2,
    yardCeiling: 2,
    ordinaryReserve: 2,
    separateCrawlerHeadroom: 0,
    completionGapMs: 2900,
  });
});

test.each([
  ["late uploads", day, { ...raw, until: new Date(logUntil - 1).toISOString() }],
  ["wrong publication", { ...day, runs: [{ events, run: { ...run, pages: 3 } }] }, raw],
  ["omitted report", { ...day, failedReportIds: ["missing"] }, raw],
  [
    "retried chunk",
    {
      ...day,
      runs: [
        {
          run,
          events: [...events, { ...events[2], ...event("step_retried", start + 2500, true) }],
        },
      ],
    },
    raw,
  ],
  [
    "open transfer",
    day,
    {
      ...raw,
      reports: [
        {
          ...object,
          report: { ...report, rows: [{ ...row(2000), timing: [start + 2000, null] }, row(5000)] },
        },
      ],
    },
  ],
  [
    "unattributed host send",
    day,
    { ...raw, reports: [{ ...object, report: { ...report, source: "other" } }] },
  ],
  [
    "out-of-window emission",
    day,
    { ...raw, reports: [{ ...object, uploadedAt: new Date(start + 10001).toISOString() }] },
  ],
] satisfies ReadonlyArray<readonly [string, Day, Raw]>)(
  "withholds both caps for %s",
  async (_reason, ledger, capture) => {
    expect((await judge(ledger, capture)).limits).toBeNull();
  },
);

test("old pinned workflows earn no new deployment credit", async () => {
  expect((await judge(day, raw, "dpl_other")).unresolved).toContain(
    "workflow-history-or-deployment",
  );
});

test("closes sends before midnight delivered by a step that finishes the next day", async () => {
  const end = start + dayMs;

  const boundary = [
    event("run_created", end - 15_000, false),
    event("step_created", end - 10_000, true),
    event("step_started", end - 10_000, true),
    event("step_completed", end + 500, true),
    event("run_completed", end + 3000, false),
  ];

  const ledger = {
    ...day,
    runs: [
      {
        run: { ...run, startedAt: end - 12_000, completedAt: end + 800, publishedAt: end + 2000 },
        events: boundary,
      },
    ],
  };

  const captured = {
    ...raw,
    reports: [
      {
        ...object,
        uploadedAt: new Date(end + 100).toISOString(),
        report: { ...report, rows: [row(dayMs - 4000), row(dayMs - 1200)] },
      },
    ],
  };

  expect((await judge(ledger, captured)).limits?.yardCeiling).toBe(2);
});
