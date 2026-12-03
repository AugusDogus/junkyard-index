import {
  type MultiYardRelease,
  replayMultiYardArchive,
} from "@junkyard-index/crawlers/multi-yard-ordinary";
import { Effect } from "effect";
import type { CensusIdentity, CensusPart, CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { conflict, sourceQuality } from "../publication/source-policy.ts";

export const multiYardPublicationIdentity = (release: MultiYardRelease): CensusIdentity => ({
  source: release.source,
  day: release.day,
  runId: release.candidateRunId,
  closureSha256: release.manifestSha256,
});

export function prepareMultiYardPublication(
  priorAccepted: number,
  ...archive: Parameters<typeof replayMultiYardArchive>
) {
  return Effect.gen(function* () {
    const [release] = archive;
    const { manifest: ordinary, snapshot, evidence } = yield* replayMultiYardArchive(...archive);

    if (priorAccepted !== ordinary.predecessor.accepted)
      return yield* conflict(
        "The accepted ordinary predecessor differs from the candidate baseline.",
      );

    const { yards, vehicles, observedYards, accounting } = snapshot;
    const accepted = new Set(vehicles.map(({ vin }) => vin));
    const preserved = observedYards.filter(({ vin }) => !accepted.has(vin));
    const parts: CensusPart[] = [];
    const { raw, excluded, rejected, duplicates } = accounting;

    for (let offset = 0; offset < vehicles.length; offset += 500) {
      const batch = vehicles.slice(offset, offset + 500);
      const first = offset === 0;
      const observed = batch.map(({ vin, locationCode }) => ({ vin, locationCode }));
      const processed = batch.length + (first ? rejected + duplicates : 0);

      parts.push({
        ordinal: parts.length,
        yards: first ? [...yards] : [],
        vehicles: batch,
        observed: first ? [...observed, ...preserved] : observed,
        raw: processed + (first ? excluded : 0),
        processed,
        rejected: first ? rejected : 0,
        reportedDuplicates: first ? duplicates : 0,
      });
    }

    const [first, ...rest] = parts;

    const [firstYard, ...otherYards] = yards.map(({ code }) => ({
      code,
      disposition: "accepted" as const,
    }));

    if (!first || !firstYard)
      return yield* conflict("The verified multi-yard census has no staging parts or yard.");

    const manifest = {
      ...multiYardPublicationIdentity(release),
      startedAt: ordinary.startedAt,
      ordinaryClock: ordinary.ordinaryClock,
      priorAccepted,
      parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
      yards: [firstYard, ...otherYards],
      expected: {
        raw,
        processed: raw - excluded,
        unique: vehicles.length,
        rejected,
        reportedDuplicates: duplicates,
      },
    } satisfies CensusPlan;

    const quality = sourceQuality(manifest, null);

    if (quality) return yield* conflict(quality);

    const predecessorYards =
      ordinary.source === "byot"
        ? yards.map(({ code }, index) => ({
            code,
            accepted: ordinary.byot.priorCounts[index] ?? 0,
          }))
        : null;

    return {
      manifest,
      parts,
      evidence,
      previousPublishedAt: ordinary.predecessor.publishedAt,
      predecessorYards,
    };
  });
}
