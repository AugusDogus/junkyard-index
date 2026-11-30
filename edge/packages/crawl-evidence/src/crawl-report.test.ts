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
