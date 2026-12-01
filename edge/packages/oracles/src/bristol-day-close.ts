import { checkRawBristolDispatches } from "./bristol-forward-raw.ts";
import type { RetainedBristolWindow } from "./bristol-ledger-projection.ts";
import { Effect } from "effect";
import { BristolDayEvidence, dayMs, deliveryHorizonMs, utcStart } from "./bristol-day-evidence.ts";
import { CrawlCapture, summarizeTraffic } from "./crawl-traffic-summary.ts";
import { sourceWindows } from "./bristol-source-windows.ts";
import { CaptureFailed } from "./private-capture.ts";

type Evidence = typeof BristolDayEvidence.Type;

type Capture = typeof CrawlCapture.Type;

export function closeBristolDay(
  evidence: Evidence,
  capture: Capture,
  deployments: ReadonlySet<string>,
  retained?: RetainedBristolWindow,
) {
  return Effect.gen(function* () {
    const start = utcStart(evidence.day);

    if (start === null || capture.stack !== "vercel")
      return yield* new CaptureFailed({
        message: "Use a valid UTC day and a verified Vercel R2 capture.",
      });

    const utcDay = start / dayMs,
      closeAfter = start + dayMs + deliveryHorizonMs;

    const { steps, unresolved: sourceIssues } = sourceWindows(evidence, deployments, start);
    const unresolved = new Set<string>(sourceIssues);

    if ((evidence.day === "2026-12-02") !== (retained !== undefined))
      return yield* new CaptureFailed({
        message:
          "The forward Bristol raw reference requires the privately restored native dispatch archive.",
      });

    const native = retained
      ? yield* checkRawBristolDispatches(retained, capture, steps, utcDay)
      : undefined;

    if (native?.mismatch) unresolved.add("native-dispatches-versus-r2");

    const open = Date.parse(capture.from),
      close = Date.parse(capture.until);

    if (
      !Number.isFinite(open) ||
      !Number.isFinite(close) ||
      open > start ||
      close < closeAfter ||
      evidence.logUntil < closeAfter ||
      evidence.capturedAt < evidence.logUntil
    )
      unresolved.add("dispatch-day-or-late-upload-window");
    const totals = yield* summarizeTraffic(capture);
    const pacing = totals.bristolPacing.find((d) => d.utcDay === utcDay);
    const ids = new Set<string>();

    let reports = 0,
      yard = 0,
      timed = 0,
      incomplete = 0,
      outsideChunk = 0,
      unconfirmed = 0;

    for (const item of capture.reports) {
      const r = item.report,
        at = Date.parse(item.uploadedAt);

      if (!Number.isFinite(at) || at < open || at >= close)
        unresolved.add("report-upload-outside-manifest");

      if (r.source === "alshned") ids.add(r.id);

      if (
        r.source === "alshned" &&
        r.rows.some(
          (row) =>
            row.utcDay === utcDay &&
            row.host !== "alshnedauto.com" &&
            row.outcome.kind !== "cached",
        )
      )
        unresolved.add("unexpected-bristol-host");

      const rows = r.rows.filter(
        (row) => row.host === "alshnedauto.com" && row.outcome.kind !== "cached",
      );

      const contributes = rows.some((row) => row.utcDay === utcDay);

      if (contributes) reports++;

      if (r.source !== "alshned") {
        if (contributes) unresolved.add("shared-host-contributor");
        continue;
      }

      if (!rows.length) continue;
      const windows = steps.filter((s) => s.start <= at && at <= s.end);
      const window = windows.length === 1 ? windows[0] : undefined;

      if (!contributes && !window) continue;

      if (window) window.reports++;
      else outsideChunk++;

      // A chunk can span midnight. Reconcile the whole run to its checkpointed
      // pages, charging only attempts dispatched on the selected UTC day.
      for (const row of rows) {
        const today = row.utcDay === utcDay;

        const accepted =
          row.outcome.kind === "response" && row.outcome.status === 200 && !row.outcome.challenge;

        if (today && row.yard === "bristol") yard += row.count;

        if (today && !accepted) unconfirmed += row.count;

        if (!row.timing) continue;

        if (today) timed++;
        const [sent, finished] = row.timing;

        if (today && finished === null) incomplete++;

        if (!window || sent < window.start || finished === null || finished > at) {
          unresolved.add("send-or-completion-outside-chunk");
          continue;
        }

        if (accepted) window.pages++;
      }
    }

    const missingFailures = (
      retained?.deliveries.failedReportIds ?? evidence.failedReportIds
    ).filter((id) => !ids.has(id)).length;

    const host = pacing?.observed ?? 0;

    if (missingFailures) unresolved.add("unreconciled-delivery-failures");

    if (!host || !evidence.runs.length) unresolved.add("missing-ordinary-traffic");

    if (host !== yard || host !== timed || incomplete || unconfirmed)
      unresolved.add("physical-attempt-attribution");

    if (outsideChunk || steps.some((s) => s.reports === 0)) unresolved.add("chunk-report-coverage");

    if (
      evidence.runs.some(
        ({ run }) =>
          steps.filter((s) => s.run === run.runId).reduce((n, s) => n + s.pages, 0) !== run.pages,
      )
    )
      unresolved.add("checkpoint-pages-versus-physical-sends");
    const gap = pacing?.minimumGapMs ?? null;

    if (gap === null || gap < 0) unresolved.add("completion-to-next-send-pacing");

    const result = {
      day: evidence.day,
      host,
      yard,
      timed,
      incomplete,
      unconfirmed,
      minimumGapMs: gap,
      reports,
      workflowChunks: steps.length,
      chunksWithReports: steps.filter((s) => s.reports > 0).length,
      acceptedSourceRuns: evidence.runs.filter(
        ({ run }) =>
          run.status === "success" && run.acceptance === "accepted" && run.publishedAt !== null,
      ).length,
      checkpointPages: evidence.runs.reduce((n, { run }) => n + run.pages, 0),
      missingFailures,
      outsideChunk,
      unresolved: [...unresolved].sort(),
      limits:
        unresolved.size || gap === null
          ? null
          : {
              hostCeiling: host,
              yardCeiling: yard,
              ordinaryReserve: yard,
              separateCrawlerHeadroom: 0,
              completionGapMs: Math.max(2500, gap),
            },
    };

    return native
      ? {
          ...result,
          nativeDeliveryFailures: native.nativeDeliveryFailures,
          archive: native.archive,
        }
      : result;
  });
}
