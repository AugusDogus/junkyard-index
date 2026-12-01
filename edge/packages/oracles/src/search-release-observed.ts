import { Effect } from "effect";
import { validateBuyer } from "./boat-window-buyer.ts";
import { inspectCandidateHour, type CandidateHourInput } from "./candidate-witness-hour.ts";
import { digest } from "./candidate-slot.ts";
import { unionLogSlices } from "./hourly-shadow-log.ts";
import { windowFromBuckets } from "./hourly-shadow-window.ts";
import { CaptureFailed } from "./private-capture.ts";
import { releaseObservedDays } from "./search-release-observed-day.ts";
import { releaseCandidatePages, type ReleaseObservedPage } from "./search-release-observed-page.ts";
import { corroborate } from "./shadow-log-window.ts";

function readBuyer(input: CandidateHourInput, index: number) {
  return Effect.try({
    try: () => {
      if (Buffer.byteLength(input.buyer) > 3 * 1024 * 1024) throw Error();
      const value: unknown = JSON.parse(input.buyer);

      if (JSON.stringify(value) !== input.buyer) throw Error();

      return validateBuyer(value, index);
    },
    catch: () =>
      new CaptureFailed({ message: "Invalid sealed buyer receipt for hour " + index + "." }),
  });
}

export function observeReleaseWindow(
  inputs: readonly (CandidateHourInput | null)[],
  approvedVersions: readonly string[],
) {
  return Effect.gen(function* () {
    if (inputs.length !== 48)
      return yield* new CaptureFailed({
        message: "Provide all 48 fixed hourly positions, with null for a missing buyer receipt.",
      });
    const versions = new Set(approvedVersions);

    const hours = yield* Effect.forEach(inputs, (input, index) =>
      Effect.gen(function* () {
        if (!input) return null;

        if (
          input.slotDigests &&
          (input.slotDigests.length !== 16 ||
            input.slotDigests.some((v) => v !== null && !/^[a-f0-9]{64}$/u.test(v)))
        )
          return yield* new CaptureFailed({
            message: "Expected the complete 16-slot relay digest roster for hour " + index + ".",
          });

        if (input.supplement !== undefined && Buffer.byteLength(input.supplement) > 3584 * 1024)
          return yield* new CaptureFailed({
            message:
              "Candidate supplement exceeds the deployed relay bound for hour " + index + ".",
          });
        const buyer = yield* readBuyer(input, index);
        const evidence = yield* inspectCandidateHour(input, index, versions);

        return {
          buyer,
          buyerSha256: digest(input.buyer),
          candidate: releaseCandidatePages(evidence),
        };
      }),
    );

    const buyers = hours.map((h) => h?.buyer ?? null);

    const buckets = new Map(
      hours.flatMap((h, i) => (h ? [[i, h.buyer.redis.bucket] as const] : [])),
    );

    const window = yield* windowFromBuckets(buckets);
    const logs = unionLogSlices(buyers.flatMap((h) => (h ? [h.logs] : [])));
    const global = corroborate(window, logs);

    if (!Number.isSafeInteger(global.summary.collectorRefusals))
      return yield* new CaptureFailed({
        message: "Buyer refusal count exceeds the safe integer range.",
      });
    const pages: ReleaseObservedPage[] = [];

    for (const m of global.matches) {
      const i = m.possibleLogRows[0];

      if (m.status !== "complete" || m.possibleLogRows.length !== 1 || i === undefined) continue;

      const physical = logs[i],
        hour = hours[m.hour],
        record = hour?.buyer.redis.bucket.records[m.record];

      if (
        !physical ||
        !hour ||
        !record ||
        record.submission.kind !== "paired" ||
        !record.submission.grant
      )
        continue;
      const { submission } = record;
      const physicalSha256 = digest(JSON.stringify(physical));

      for (const observedPage of submission.pages) {
        pages.push({
          hour: m.hour,
          record: m.record,
          ordinal: observedPage.ordinal,
          logRow: i,
          receivedAt: record.receivedAt,
          sentAt: submission.sentAt,
          backendAt: Date.parse(physical.timestamp),
          buyerSha256: hour.buyerSha256,
          physicalSha256,
          observedPage,
          grant: record.submission.grant,
          source: hour.buyer.source,
          candidate: hour.candidate(m.record, observedPage.ordinal, physical),
        });
      }
    }

    const days = releaseObservedDays(buyers, logs, global, pages);

    return {
      pages,
      days,
      sourceSummary: {
        ...global.summary,
        missingBuyerHours: days.flatMap((d) => d.missingBuyerHours),
        absentSourceHours: days.flatMap((d) => d.absentSourceHours),
        archiveGapHours: days.flatMap((d) => d.archiveGapHours),
        recordedBackendEvidenceSufficient:
          global.summary.recordedBackendEvidenceSufficient &&
          days.every(
            (d) =>
              !d.missingBuyerHours.length &&
              !d.absentSourceHours.length &&
              !d.archiveGapHours.length,
          ),
      },
    };
  });
}
