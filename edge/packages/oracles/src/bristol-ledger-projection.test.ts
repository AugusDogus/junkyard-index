import { expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { projectBristolLedger, reportTag, sha256 } from "./bristol-ledger-projection.ts";

test("only the project-side join carries the keyed delivery failure identifiers", async () => {
  const key = Redacted.make("fixture-secret-with-at-least-32-bytes");

  const result = await Effect.runPromise(
    projectBristolLedger(
      {
        day: "2026-12-01",
        capturedAt: 0,
        logUntil: 0,
        runs: [],
        failedReportIds: ["fixture-report-id"],
      },
      new Set(),
      key,
    ),
  );

  expect(result.join.failedReports).toEqual([reportTag(key, "2026-12-01", "fixture-report-id")]);
  expect(result.ledger.joinDigest).toBe(sha256(JSON.stringify(result.join)));
  expect(JSON.stringify(result.ledger)).not.toContain("fixture-report-id");
  expect(result.ledger.logClosed).toBe(false);
});
