import { Effect } from "effect";
import {
  BristolDayEvidence,
  chunkName,
  dayMs,
  deliveryHorizonMs,
  utcStart,
} from "./bristol-day-evidence.ts";
import { CrawlCapture, summarizeTraffic } from "./crawl-traffic-summary.ts";
import { CaptureFailed } from "./private-capture.ts";

type Evidence = typeof BristolDayEvidence.Type;

type Capture = typeof CrawlCapture.Type;

type Step = { id: string; run: string; start: number; end: number; pages: number; reports: number };

function sourceWindows(evidence: Evidence, acceptable: ReadonlySet<string>, start: number) {
  const steps: Step[] = [];
  const unresolved = new Set<string>();

  for (const { run, events } of evidence.runs) {
    if (
      !run.workflow ||
      run.sourceRunId !== run.runId + ":alshned" ||
      run.startedAt >= start + dayMs ||
      run.completedAt === null ||
      run.completedAt < start ||
      run.completedAt < run.startedAt ||
      run.status !== "success" ||
      run.acceptance !== "accepted" ||
      run.publishedAt === null ||
      run.publishedAt < run.completedAt ||
      run.pages === 0
    )
      unresolved.add("source-run-publication");

    if (
      !events.some((e) => e.eventType === "run_completed") ||
      !events.some((e) => e.eventType === "run_created") ||
      events.some(
        (e) => e.runId !== run.workflow || !e.deploymentId || !acceptable.has(e.deploymentId),
      ) ||
      new Set(events.map((e) => e.eventId)).size !== events.length
    )
      unresolved.add("workflow-history-or-deployment");
    const chunks = new Map<string | null, Array<(typeof events)[number]>>();

    for (const e of events) {
      if (e.stepName !== chunkName) continue;
      const group = chunks.get(e.correlationId) ?? [];
      group.push(e);
      chunks.set(e.correlationId, group);
    }

    if (!chunks.size) unresolved.add("missing-chunk-steps");

    for (const [id, history] of chunks) {
      const opened = history.find((e) => e.eventType === "step_started");
      const completed = history.find((e) => e.eventType === "step_completed");

      const left = Date.parse(opened?.createdAt ?? ""),
        right = Date.parse(completed?.createdAt ?? "");

      if (
        !id ||
        history.length !== 3 ||
        !history.some((e) => e.eventType === "step_created") ||
        !Number.isFinite(left) ||
        !Number.isFinite(right) ||
        left > right
      ) {
        unresolved.add("chunk-retry-or-open-history");
        continue;
      }

      steps.push({ id, run: run.runId, start: left, end: right, pages: 0, reports: 0 });
    }
  }

  return { steps, unresolved };
}

export function closeBristolDay(
  evidence: Evidence,
  capture: Capture,
  deployments: ReadonlySet<string>,
) {
  return Effect.gen(function* () {
    const start = utcStart(evidence.day);

    if (start === null || capture.stack !== "vercel")
      return yield* new CaptureFailed({
        message: "Use a valid UTC day and a verified Vercel R2 capture.",
      });

    const utcDay = start / dayMs,
      closeAfter = start + dayMs + deliveryHorizonMs;

    const { steps, unresolved } = sourceWindows(evidence, deployments, start);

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

    const missingFailures = evidence.failedReportIds.filter((id) => !ids.has(id)).length;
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

    return {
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
  });
}
