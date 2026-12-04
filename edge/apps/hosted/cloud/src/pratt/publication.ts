import {
  type PrattOrdinaryRelease,
  replayPrattArchive,
} from "@junkyard-index/crawlers/pratt-archive";
import { Effect } from "effect";
import type { CensusIdentity, CensusPart, CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { conflict } from "../publication/source-policy.ts";

export const prattPublicationIdentity = (release: PrattOrdinaryRelease): CensusIdentity => ({
  source: "pratt",
  day: release.day,
  runId: release.candidateRunId,
  closureSha256: release.manifestSha256,
});

export function preparePrattPublication(
  priorAccepted: number,
  ...archive: Parameters<typeof replayPrattArchive>
) {
  return Effect.gen(function* () {
    const [release] = archive;
    const { manifest: ordinary, result } = yield* replayPrattArchive(...archive);

    if (priorAccepted !== ordinary.previous.accepted)
      return yield* conflict(
        "Pratt accepted legacy predecessor count differs from the candidate publication baseline.",
      );

    const [yard] = result.yards;

    if (!yard) return yield* conflict("Pratt replay did not establish the Hoxie yard.");
    const { recordsProcessed, recordsRejected, duplicateVehicles } = result.accounting;
    const accepted = new Set(result.vehicles.map(({ vin }) => vin));

    const preserved = result.observedVins.flatMap((vin) =>
      accepted.has(vin) ? [] : [{ vin, locationCode: yard.code }],
    );

    const parts: CensusPart[] = [];

    for (let offset = 0; offset < result.vehicles.length; offset += 500) {
      const first = offset === 0;
      const vehicles = result.vehicles.slice(offset, offset + 500);
      const observed = vehicles.map(({ vin, locationCode }) => ({ vin, locationCode }));
      const processed = vehicles.length + (first ? recordsRejected + duplicateVehicles : 0);
      parts.push({
        ordinal: parts.length,
        yards: first ? [yard] : [],
        vehicles,
        observed: first ? [...observed, ...preserved] : observed,
        raw: processed,
        processed,
        rejected: first ? recordsRejected : 0,
        reportedDuplicates: first ? duplicateVehicles : 0,
      });
    }

    const [first, ...rest] = parts;

    if (!first) return yield* conflict("Pratt publication is missing its native census parts.");

    const manifest = {
      ...prattPublicationIdentity(release),
      startedAt: ordinary.startedAt,
      ordinaryClock: ordinary.ordinaryClock,
      priorAccepted,
      explicitlyObservedVins: result.observedVins,
      parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
      yards: [{ code: yard.code, disposition: "accepted" }],
      expected: {
        raw: recordsProcessed,
        processed: recordsProcessed,
        rejected: recordsRejected,
        unique: result.vehicles.length,
        reportedDuplicates: duplicateVehicles,
      },
    } satisfies CensusPlan;

    return {
      manifest,
      parts,
      evidence: result.evidence,
      previousPublishedAt: ordinary.previous.publishedAt,
    };
  });
}
