import { Schema } from "effect";
import { BristolDayEvidence, chunkName, dayMs } from "./bristol-day-evidence.ts";

type Evidence = typeof BristolDayEvidence.Type;

export const LedgerIssue = Schema.Literals([
  "source-run-publication",
  "workflow-history-or-deployment",
  "missing-chunk-steps",
  "chunk-retry-or-open-history",
]);

type Step = { id: string; run: string; start: number; end: number; pages: number; reports: number };

export function sourceWindows(evidence: Evidence, acceptable: ReadonlySet<string>, start: number) {
  const steps: Step[] = [];
  const unresolved = new Set<typeof LedgerIssue.Type>();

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
