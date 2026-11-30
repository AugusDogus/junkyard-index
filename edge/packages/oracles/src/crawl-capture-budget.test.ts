import { expect, test } from "bun:test";
import { dailyCaptureLimit, dailyCaptureLimits } from "./crawl-capture-budget.ts";

test("allows the bounded manifest and preserves a failure for each exceeded read limit", () => {
  const { listPagesPerPass: p, selectedObjects: n, selectedBytes: b } = dailyCaptureLimits;
  expect(dailyCaptureLimit(p, n, b)).toBeNull();
  expect(dailyCaptureLimit(p + 1, n, b)).toBe("listing pages");
  expect(dailyCaptureLimit(p, n + 1, b)).toBe("objects");
  expect(dailyCaptureLimit(p, n, b + 1)).toBe("bytes");
});
