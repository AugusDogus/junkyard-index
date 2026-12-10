import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { decodeReport } from "./crawl-report.ts";

const row = {
  utcDay: 20_787,
  host: "inventory.example.org",
  transport: "http",
  outcome: { kind: "response", status: 429, challenge: false },
  count: 2,
} as const;

const report = {
  id: "ecb0025c-1433-4f00-a5a6-8e7d63417e58",
  source: "alpha",
  stack: "vercel",
  rows: [row],
} as const;

describe("crawl evidence", () => {
  test("preserves retry counts, browser cache hits and unanswered dispatches", async () => {
    const input = {
      ...report,
      rows: [
        row,
        { ...row, outcome: { kind: "unanswered" } },
        { ...row, transport: "browser", outcome: { kind: "cached" } },
      ],
    } as const;

    expect(await Effect.runPromise(decodeReport(input))).toEqual(input);
  });

  test.each([
    { ...report, authorization: "private" },
    { ...report, rows: [{ ...row, host: "inventory.example.org/?secret=1" }] },
    { ...report, rows: [{ ...row, headers: {} }] },
    { ...report, rows: [{ ...row, count: 0 }] },
    { ...report, rows: Array.from({ length: 257 }, () => row) },
  ])("rejects extra fields, URLs and invalid counts or batch sizes", async (input) => {
    expect(await Effect.runPromise(Effect.isFailure(decodeReport(input)))).toBe(true);
  });
});

const sentAt = 20_787 * 86_400_000 + 100;

const attempt = {
  ...row,
  host: "alshnedauto.com",
  yard: "bristol",
  count: 1,
  timing: [sentAt, sentAt + 25],
} as const;

const measured = { ...report, source: "alshned", rows: [attempt] };

test("accepts a physical Bristol attempt, including unfinished bodies", async () => {
  for (const finished of [sentAt + 25, null]) {
    const input = { ...measured, rows: [{ ...attempt, timing: [sentAt, finished] as const }] };
    expect(await Effect.runPromise(decodeReport(input))).toEqual(input);
  }
});

test.each([
  { ...measured, source: "other" },
  ...[
    { ...attempt, count: 2 },
    { ...attempt, yard: "elsewhere" },
    { ...attempt, host: "budget.example.org" },
    { ...attempt, transport: "browser" },
    { ...attempt, outcome: { kind: "cached" } },
    { ...attempt, timing: [sentAt + 86_400_000, null] },
    { ...attempt, timing: [sentAt, sentAt - 1] },
  ].map((entry) => ({ ...measured, rows: [entry] })),
])("rejects unrelated or ambiguous timed attempts", async (input) => {
  expect(await Effect.runPromise(Effect.isFailure(decodeReport(input)))).toBe(true);
});

const ario = "ario:04ed1ce5-f1a6-4f90-b9ef-9568c78e5af2";

test.each([
  ["alpha", "south_YARD-2"],
  ["chesterfield", "Fort Lee"],
  ["tearapart", "SALT LAKE CITY"],
  ["autorecycler", ario],
])("preserves canonical yard identity for %s", async (source, yard) => {
  const input = { ...report, source, rows: [{ ...row, yard }] };
  expect(await Effect.runPromise(decodeReport(input))).toEqual(input);
});

test.each([
  ["alpha", "Fort Lee"],
  ["chesterfield", "FORT LEE"],
  ["tearapart", "salt lake city"],
  ["tearapart", "SALT LAKE CITY "],
  ["autorecycler", "ario:not-a-uuid"],
  ["autorecycler", ario + "/"],
  ["alpha", ario],
  ["alpha", "x".repeat(129)],
  ["alpha", ""],
  ["source with spaces", "south"],
])("refuses ambiguous codes or unsupported source syntax for %s", async (source, yard) => {
  expect(
    await Effect.runPromise(
      Effect.isFailure(decodeReport({ ...report, source, rows: [{ ...row, yard }] })),
    ),
  ).toBe(true);
});

test("accepts Tulsa physical timings only for its recorded source, host and yard", async () => {
  const tulsa = { ...attempt, host: "chasencarsauto.com", yard: "tulsa" };
  const input = { ...measured, source: "chasencars", rows: [tulsa] };
  expect(await Effect.runPromise(decodeReport(input))).toEqual(input);

  for (const wrong of [
    { ...input, source: "alshned" },
    { ...input, rows: [{ ...tulsa, host: "alshnedauto.com" }] },
    { ...input, rows: [{ ...tulsa, yard: "bristol" }] },
  ]) {
    expect(await Effect.runPromise(Effect.isFailure(decodeReport(wrong)))).toBe(true);
  }
});

test("preserves exact Row52 GET target digests across source labels and stacks", async () => {
  const target = { ...row, host: "api.row52.com", row52TargetSha256: "a".repeat(64) };

  for (const stack of ["vercel", "cloudflare"] as const) {
    const input = { ...report, stack, rows: [target] };
    expect(await Effect.runPromise(decodeReport(input))).toEqual(input);
  }

  for (const bad of [
    { ...target, row52TargetSha256: "abc" },
    { ...target, host: "other.example.com" },
    { ...target, transport: "browser" },
    { ...target, outcome: { kind: "cached" } },
  ]) {
    expect(
      await Effect.runPromise(Effect.isFailure(decodeReport({ ...report, rows: [bad] }))),
    ).toBe(true);
  }
});
