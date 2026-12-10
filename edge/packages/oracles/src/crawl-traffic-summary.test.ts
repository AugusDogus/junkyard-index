import { row52DispatchDays } from "./row52-traffic.ts";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { CrawlCapture, summarizeTraffic } from "./crawl-traffic-summary.ts";

const row = {
  utcDay: 20_000,
  host: "inventory.example.org",
  transport: "http",
  count: 2,
  outcome: { kind: "response", status: 429, challenge: true },
} as const;

const first = {
  id: "9f184564-2df3-44ca-bc86-ee37fc506b14",
  source: "source_a",
  stack: "vercel",
  rows: [row],
} as const;

const second = {
  ...first,
  source: "source_b",
  rows: [
    { ...row, yard: "north", transport: "browser", outcome: { kind: "cached" }, count: 5 },
    { ...row, yard: "north", transport: "browser", outcome: { kind: "unanswered" }, count: 3 },
  ],
} as const;

const capture: typeof CrawlCapture.Type = {
  stack: "vercel",
  from: "2026-11-30T00:00:00Z",
  until: "2026-11-30T15:00:00Z",
  reports: [first, second].map((report) => ({
    uploadedAt: "2026-11-30T14:00:00Z",
    etag: "fixture",
    report,
  })),
};

test("combines shared hosts, charges unanswered requests once and excludes cache hits", () => {
  const result = Effect.runSync(summarizeTraffic(capture));
  expect(result.hostDays).toHaveLength(1);
  expect(result.totals).toEqual({
    dispatched: 5,
    cached: 5,
    unanswered: 3,
    forbidden: 0,
    rateLimited: 2,
    challenged: 2,
    withoutYard: 2,
    browserDispatches: 3,
  });
  expect(result.sourceHostYardDays.map((x) => [x.source, x.yard, x.dispatched])).toEqual([
    ["source_a", null, 2],
    ["source_b", "north", 3],
  ]);
});

test("refuses to count repeated identities or reports imported from another stack", () => {
  const duplicate = Effect.runSync(
    Effect.flip(
      summarizeTraffic({
        ...capture,
        reports: [...capture.reports, ...capture.reports],
      }),
    ),
  );

  expect(duplicate.message).toContain("Duplicate crawl report");
  const mixed = Effect.runSync(Effect.flip(summarizeTraffic({ ...capture, stack: "cloudflare" })));
  expect(mixed.message).toContain("Expected cloudflare, found vercel");
});

test("orders Bristol attempts by dispatch, including late uploads and unfinished transfers", () => {
  const day = 20787;
  const at = day * 86_400_000;

  const timed = {
    utcDay: day,
    host: "alshnedauto.com",
    yard: "bristol",
    count: 1,
    transport: "http",
    outcome: { kind: "unanswered" },
  } as const;

  const makeReport = (rows: (typeof CrawlCapture.Type.reports)[number]["report"]["rows"]) => ({
    ...capture,
    from: new Date(at).toISOString(),
    until: new Date(at + 2 * 86_400_000).toISOString(),
    reports: [
      {
        uploadedAt: new Date(at + 86_400_000 + 25).toISOString(),
        etag: "late-report",
        report: { ...first, source: "alshned", rows },
      },
    ],
  });

  const rows = [
    { ...timed, timing: [at + 3000, at + 3500] },
    { ...timed, timing: [at, at + 400] },
  ] as const;

  const expected = {
    utcDay: day,
    observed: 2,
    untimed: 0,
    unfinished: 0,
    minimumGapMs: 2600,
    uploadWindowIncludesUtcDay: true,
  };

  expect(Effect.runSync(summarizeTraffic(makeReport(rows))).bristolPacing).toEqual([expected]);
  expect(
    Effect.runSync(summarizeTraffic(makeReport([...rows, { ...timed, timing: [at + 6000, null] }])))
      .bristolPacing,
  ).toEqual([{ ...expected, observed: 3, unfinished: 1, minimumGapMs: null }]);
  expect(
    Effect.runSync(summarizeTraffic(makeReport([...rows, { ...timed, count: 5 }]))).bristolPacing,
  ).toEqual([{ ...expected, observed: 7, untimed: 5, minimumGapMs: null }]);
});

test("counts grouped Row52 requests once at the host and once per touched location", () => {
  const group = "1".repeat(64);
  const directory = "2".repeat(64);
  const host = "api.row52.com";

  const reports = [
    {
      report: {
        ...first,
        rows: [
          { ...row, host, row52TargetSha256: group },
          { ...row, host, count: 1, outcome: { kind: "unanswered" }, row52TargetSha256: group },
          { ...row, host, count: 1, row52TargetSha256: directory },
          { ...row, host, count: 1, row52TargetSha256: "3".repeat(64) },
          { ...row, host, count: 1 },
          { ...row, host, outcome: { kind: "cached" } },
        ],
      },
    },
  ] as const;

  expect(row52DispatchDays(reports, { [group]: ["12", "17"], [directory]: [] })).toEqual([
    {
      utcDay: row.utcDay,
      hostDispatches: 6,
      directoryDispatches: 1,
      groupedDispatches: 3,
      unknownDispatches: 2,
      byLocation: { "12": 3, "17": 3 },
    },
  ]);
});
