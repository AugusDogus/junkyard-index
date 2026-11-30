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
