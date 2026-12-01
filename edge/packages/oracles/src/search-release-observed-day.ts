import { isDeepStrictEqual } from "node:util";
import type { BuyerHour } from "./boat-window-buyer.ts";
import { HOUR_MS, WINDOW_END, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { archivedPanelOrdinals, type ArchivedLog } from "./shadow-log-page.ts";
import type { corroborate } from "./shadow-log-window.ts";
import type { ReleaseObservedPage } from "./search-release-observed-page.ts";

const dayAt = (t: number): 0 | 1 => (t < WINDOW_START + 24 * HOUR_MS ? 0 : 1);
const within = (t: number) => t >= WINDOW_START && t < WINDOW_END;

const blankDay = (day: 0 | 1) => ({
  day,
  start: WINDOW_START + day * 24 * HOUR_MS,
  missingBuyerHours: Array.of<number>(),
  absentSourceHours: Array.of<number>(),
  archiveGapHours: Array.of<number>(),
  hoursWithoutArchivedBatches: Array.of<number>(),
  hoursWithoutStoredPackets: Array.of<number>(),
  collectorRefusals: 0,
  incompleteSubmissionsOrPages: 0,
  outsidePanelSubqueries: 0,
  auxiliarySubqueries: 0,
  ambiguousBatches: 0,
  unmatchedBatches: 0,
  truncatedOrInsufficientBatches: 0,
  firstVinOnlyBatches: 0,
  omittedTrustedPages: 0,
  unobservedPanelBatches: 0,
  unscopedArchiveBatches: 0,
  outsidePanelArchiveBatches: 0,
  completePages: 0,
  completeNonemptyPages: 0,
  stableCorroboratedPages: 0,
  candidateCheckpointChangedPages: 0,
  laterMeasurementPages: 0,
  missingCandidatePages: 0,
});

// Attribute globally unique matches to the physical backend day. Uncertain matches can
// affect both adjacent days. The receiver timestamp owns collector losses.
export function releaseObservedDays(
  hours: readonly (BuyerHour | null)[],
  logs: readonly (typeof ArchivedLog.Type)[],
  global: ReturnType<typeof corroborate>,
  pages: readonly ReleaseObservedPage[],
) {
  const days = [blankDay(0), blankDay(1)] as const;

  for (const [i, h] of hours.entries()) {
    const d = days[i < 24 ? 0 : 1];

    if (!h) {
      d.missingBuyerHours.push(i);
      continue;
    }

    if (
      isDeepStrictEqual(h.redis.bucket.coverage, {
        sourcePresence: "no-retained-records-or-counters",
      })
    )
      d.absentSourceHours.push(i);

    if (h.logs.pageLimitReached || !h.logs.lowerBracket || !h.logs.upperBracket)
      d.archiveGapHours.push(i);
    const { limits, records } = h.redis.bucket;
    d.collectorRefusals += limits.clock + limits.invalid + limits.capacity + limits.oversized;

    if (!records.length) d.hoursWithoutStoredPackets.push(i);

    for (const { submission } of records) {
      if (submission.kind !== "paired") {
        d.incompleteSubmissionsOrPages++;
        continue;
      }

      d.incompleteSubmissionsOrPages +=
        submission.invalidPages + submission.oversized + submission.unknownGrant;
      d.outsidePanelSubqueries += submission.outsidePanel;
      d.auxiliarySubqueries += submission.auxiliary;
    }
  }

  for (const i of global.summary.hoursWithoutArchivedBatches)
    days[i < 24 ? 0 : 1].hoursWithoutArchivedBatches.push(i);
  const accepted = new Set<number>();

  for (const m of global.matches) {
    const record = hours[m.hour]?.redis.bucket.records[m.record];

    if (!record || record.submission.kind !== "paired") continue;
    const one = m.possibleLogRows[0];
    const log = one === undefined ? undefined : logs[one];

    if (m.status === "complete" && one !== undefined && log) {
      accepted.add(one);
      const panel = archivedPanelOrdinals(log) ?? [];
      const ordinals = new Set(record.submission.pages.map((p) => p.ordinal));
      days[dayAt(Date.parse(log.timestamp))].omittedTrustedPages += panel.filter(
        (i) => !ordinals.has(i),
      ).length;
      continue;
    }

    const atRisk = new Set<0 | 1>([dayAt(record.receivedAt)]);

    for (const i of m.possibleLogRows) {
      const row = logs[i];

      if (row && within(Date.parse(row.timestamp))) atRisk.add(dayAt(Date.parse(row.timestamp)));
    }

    for (const id of atRisk) {
      const d = days[id];

      if (m.status === "ambiguous") d.ambiguousBatches++;
      else if (m.status === "unmatched") d.unmatchedBatches++;
      else {
        d.truncatedOrInsufficientBatches++;

        if (m.status === "retained-first-vin") d.firstVinOnlyBatches++;
      }
    }
  }

  for (const [i, row] of logs.entries()) {
    const t = Date.parse(row.timestamp);

    if (
      !within(t) ||
      accepted.has(i) ||
      row.method !== "POST" ||
      row.pathname !== "/1/indexes/*/queries" ||
      row.status !== "200"
    )
      continue;

    const scope = archivedPanelOrdinals(row),
      d = days[dayAt(t)];

    if (!scope) d.unscopedArchiveBatches++;
    else if (scope.length) d.unobservedPanelBatches++;
    else d.outsidePanelArchiveBatches++;
  }

  for (const p of pages) {
    const d = days[dayAt(p.backendAt)];
    d.completePages++;

    if (p.observedPage.orderedVins.length) d.completeNonemptyPages++;

    if (p.candidate.status === "unknown") {
      d.missingCandidatePages++;

      if (p.candidate.reason === "candidate-checkpoint-changed")
        d.candidateCheckpointChangedPages++;
    } else {
      d.stableCorroboratedPages++;

      if (p.candidate.finishedAt >= WINDOW_START + (p.hour + 2) * HOUR_MS)
        d.laterMeasurementPages++;
    }
  }

  return days;
}
