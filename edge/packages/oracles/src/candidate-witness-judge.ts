import { Effect } from "effect";
import { validateBuyer } from "./boat-window-buyer.ts";
import {
  candidatePosition,
  inspectCandidateHour,
  type CandidateHourInput,
} from "./candidate-witness-hour.ts";
import { unionLogSlices } from "./hourly-shadow-log.ts";
import { finalCandidateEvidence } from "./hourly-shadow-verdict.ts";
import { windowFromBuckets } from "./hourly-shadow-window.ts";
import { corroborate } from "./shadow-log-window.ts";
import { CaptureFailed } from "./private-capture.ts";

const fail = (message: string) => new CaptureFailed({ message });

export function judgeCandidateWindow(
  hours: readonly CandidateHourInput[],
  workerVersions: readonly string[],
) {
  return Effect.gen(function* () {
    if (hours.length !== 48)
      return yield* fail("Candidate evaluation needs all 48 immutable buyer hours.");

    const buyers = yield* Effect.try({
      try: () =>
        hours.map((h, i) => {
          if (Buffer.byteLength(h.buyer) > 3 * 1024 * 1024) throw Error();
          const input: unknown = JSON.parse(h.buyer);

          if (JSON.stringify(input) !== h.buyer) throw Error();

          return validateBuyer(input, i);
        }),
      catch: () =>
        fail("A buyer hour failed the redacted source schema, size or compact byte check."),
    });

    const window = yield* windowFromBuckets(new Map(buyers.map((h) => [h.index, h.redis.bucket])));
    const logs = unionLogSlices(buyers.map((h) => h.logs));
    const physical = corroborate(window, logs);
    const versions = new Set(workerVersions);
    const inspected = yield* Effect.forEach(hours, (h, i) => inspectCandidateHour(h, i, versions));

    const missing = { status: "candidate-unavailable", comparisons: [] } as const;

    const reports = new Map(
      buyers.map((h, i) => [
        h.index,
        { logs: h.logs.logs, report: { candidate: inspected[i]?.candidate ?? missing } },
      ]),
    );

    const independentlyRead = new Map(
      buyers.map((h, i) => {
        const item = inspected[i];

        const candidate = item
          ? {
              ...item.candidate,
              comparisons: item.candidate.comparisons.filter((row) =>
                item.confirmed.has(candidatePosition(row)),
              ),
            }
          : missing;

        return [h.index, { logs: h.logs.logs, report: { candidate } }] as const;
      }),
    );

    return {
      workerVersions: [...versions],
      hours: 48,
      archivedSupplements: inspected.filter(Boolean).length,
      missingSupplementHours: buyers.flatMap((h) => (inspected[h.index] ? [] : [h.index])),
      laterMeasurementHours: buyers.flatMap((h) => (inspected[h.index]?.late ? [h.index] : [])),
      measuredSlots: inspected.map((h) => h?.measured ?? 0).reduce((a, b) => a + b, 0),
      independentlyReadSlotDigests: inspected
        .map((h) => h?.corroboratedSlots ?? 0)
        .reduce((a, b) => a + b, 0),
      candidate: finalCandidateEvidence(window, logs, physical.matches, reports),
      corroborated: finalCandidateEvidence(window, logs, physical.matches, independentlyRead),
      gatedDays: 0,
    };
  });
}
