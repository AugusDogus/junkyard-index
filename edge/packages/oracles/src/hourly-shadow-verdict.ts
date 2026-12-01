import { Schema } from "effect";
import type { ShadowExport, corroborate } from "./shadow-log-window.ts";
import type { ArchivedLog } from "./shadow-log-page.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

export const HourlyReport = Schema.Struct({
  index: Schema.Natural,
  capturedAt: Schema.String,
  provisional: Schema.Literal(true),
  bucketSha256: digest,
  logsSha256: digest,
  checkpointSha256: digest,
  candidate: Schema.Struct({
    status: Schema.Literals([
      "no-supported-replay",
      "candidate-unavailable",
      "candidate-checkpoint-stable",
      "candidate-checkpoint-changed",
    ]),
    comparisons: Schema.Array(
      Schema.Struct({
        record: Schema.Natural,
        ordinal: Schema.Natural,
        logRow: Schema.Natural,
        observedCount: Schema.Natural,
        candidateCount: Schema.Natural,
        observedPrecision: Schema.Literals(["exact", "estimated", "unknown"]),
        orderedPageMatches: Schema.Boolean,
        currentEligibilityAgrees: Schema.Boolean,
      }),
    ),
  }),
});

export function finalCandidateEvidence(
  window: typeof ShadowExport.Type,
  trusted: readonly (typeof ArchivedLog.Type)[],
  matches: ReturnType<typeof corroborate>["matches"],
  hours: ReadonlyMap<
    number,
    {
      report: Pick<typeof HourlyReport.Type, "candidate">;
      logs: readonly (typeof ArchivedLog.Type)[];
    }
  >,
) {
  let matchedPages = 0,
    stableReplays = 0,
    missingCandidateEvidence = 0,
    differingOrderedPages = 0,
    differingExactCounts = 0,
    differingCurrentEligibility = 0;

  for (const match of matches) {
    if (match.status !== "complete" || match.possibleLogRows.length !== 1) continue;
    const packet = window.hours[match.hour]?.records[match.record]?.submission;
    const row = trusted[match.possibleLogRows[0] ?? -1];
    const evidence = hours.get(match.hour);

    if (!row || packet?.kind !== "paired" || !evidence) continue;

    for (const p of packet.pages) {
      matchedPages++;

      const comparison = evidence.report.candidate.comparisons.find(
        (c) => c.record === match.record && c.ordinal === p.ordinal,
      );

      const local = comparison && evidence.logs[comparison.logRow];

      if (
        !comparison ||
        !local ||
        evidence.report.candidate.status !== "candidate-checkpoint-stable" ||
        local.timestamp !== row.timestamp ||
        local.signature !== row.signature ||
        local.requestBody !== row.requestBody ||
        local.responseBody !== row.responseBody
      ) {
        missingCandidateEvidence++;
        continue;
      }

      stableReplays++;

      if (!comparison.orderedPageMatches) differingOrderedPages++;

      if (
        comparison.observedPrecision === "exact" &&
        comparison.observedCount !== comparison.candidateCount
      )
        differingExactCounts++;

      if (!comparison.currentEligibilityAgrees) differingCurrentEligibility++;
    }
  }

  return {
    matchedPages,
    stableReplays,
    missingCandidateEvidence,
    differingOrderedPages,
    differingExactCounts,
    differingCurrentEligibility,
    inventoryAtObservedRequest: "unverified",
    grantIdentity: "unverified",
    gatedDays: 0,
  };
}
