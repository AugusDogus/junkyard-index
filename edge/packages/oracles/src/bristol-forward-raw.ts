import { Effect, Schema } from "effect";
import type { RetainedBristolWindow } from "./bristol-ledger-projection.ts";
import type { CrawlCapture } from "./crawl-traffic-summary.ts";
import { BristolRetentionArchive } from "./bristol-projection-contract.ts";
import { CaptureFailed } from "./private-capture.ts";

type Window = { run: string; id: string; start: number; end: number };

// The reference judge reads full report IDs, native steps and R2 rows directly
// on trusted compute. It does not use private HMAC tags or the projected join.
export const checkRawBristolDispatches = Effect.fnUntraced(function* (
  retained: RetainedBristolWindow,
  capture: typeof CrawlCapture.Type,
  steps: readonly Window[],
  utcDay: number,
) {
  const { reports, failedReportIds } = retained.deliveries;

  const archive = yield* Schema.decodeUnknownEffect(BristolRetentionArchive)(retained.archive, {
    onExcessProperty: "error",
  });

  if (
    reports.length > 1000 ||
    steps.length > 256 ||
    archive.objects !== steps.length + reports.length
  )
    return yield* new CaptureFailed({
      message: "Raw Bristol archive disagrees with its native plan and terminal count.",
    });

  const expected = new Map(reports.map((batch) => [batch.id, batch]));

  if (
    expected.size !== reports.length ||
    new Set(failedReportIds).size !== failedReportIds.length ||
    failedReportIds.some((id) => !expected.has(id))
  )
    return yield* new CaptureFailed({
      message: "Raw Bristol native receipts contain duplicate or unplanned report identities.",
    });

  const seen = new Set<string>();
  let mismatch = false;

  for (const entry of capture.reports) {
    const { report } = entry;

    if (report.source !== "alshned") continue;

    if (seen.has(report.id)) mismatch = true;
    seen.add(report.id);
    const at = Date.parse(entry.uploadedAt);
    const batch = expected.get(report.id);

    if (!batch) {
      if (
        report.rows.some((row) => row.utcDay === utcDay) ||
        steps.some((window) => at >= window.start && at <= window.end)
      )
        mismatch = true;
      continue;
    }

    const { owner } = batch;

    const producing = steps.filter(
      (window) => window.run === owner.runId && window.id === owner.stepId,
    );

    const window = producing[0];

    const physical = report.rows
      .filter((row) => row.outcome.kind !== "cached")
      .reduce((n, row) => n + row.count, 0);

    if (
      owner.attempt !== 1 ||
      producing.length !== 1 ||
      !window ||
      !(window.start <= at && at <= window.end) ||
      batch.rows !== report.rows.length ||
      batch.dispatches !== physical
    )
      mismatch = true;
    expected.delete(report.id);
  }

  return {
    archive,
    mismatch: mismatch || expected.size !== 0 || reports.length === 0,
    nativeDeliveryFailures: failedReportIds.length,
  };
});
