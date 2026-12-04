import {
  type DirectModelRelease,
  replayDirectModelArchive,
} from "@junkyard-index/crawlers/model-census-ordinary";
import { Effect } from "effect";
import type { CensusIdentity, CensusPart, CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { conflict } from "../publication/source-policy.ts";

export const modelPublicationIdentity = (release: DirectModelRelease): CensusIdentity => ({
  source: release.source,
  day: release.day,
  runId: release.candidateRunId,
  closureSha256: release.manifestSha256,
});

export function prepareModelPublication(
  priorAccepted: number,
  ...archive: Parameters<typeof replayDirectModelArchive>
) {
  return Effect.gen(function* () {
    const [release] = archive;
    const { manifest: ordinary, snapshot, evidence } = yield* replayDirectModelArchive(...archive);

    if (priorAccepted !== ordinary.predecessor.accepted)
      return yield* conflict("The model census predecessor differs from the candidate baseline.");

    const { vehicles, yard, observedVins } = snapshot;
    const accepted = new Set(vehicles.map(({ vin }) => vin));

    const presence = observedVins.flatMap((vin) =>
      accepted.has(vin) ? [] : [{ vin, locationCode: yard.code }],
    );

    const { rejected, duplicates, processed } = ordinary;
    const parts: CensusPart[] = [];

    for (let offset = 0; offset < vehicles.length; offset += 500) {
      const batch = vehicles.slice(offset, offset + 500);
      const first = offset === 0;
      const observed = batch.map(({ vin, locationCode }) => ({ vin, locationCode }));
      const count = batch.length + (first ? rejected + duplicates : 0);

      parts.push({
        ordinal: parts.length,
        yards: first ? [yard] : [],
        vehicles: batch,
        observed: first ? [...observed, ...presence] : observed,
        raw: count,
        processed: count,
        rejected: first ? rejected : 0,
        reportedDuplicates: first ? duplicates : 0,
      });
    }

    const [first, ...rest] = parts;

    if (!first) return yield* conflict("The verified model archive has no staging parts.");

    const manifest = {
      ...modelPublicationIdentity(release),
      startedAt: ordinary.startedAt,
      ordinaryClock: ordinary.ordinaryClock,
      priorAccepted,
      parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
      yards: [{ code: yard.code, disposition: "accepted" }],
      expected: {
        raw: processed,
        processed,
        unique: vehicles.length,
        rejected,
        reportedDuplicates: duplicates,
      },
    } satisfies CensusPlan;

    const plan =
      release.source === "central"
        ? { ...manifest, explicitlyObservedVins: observedVins }
        : manifest;

    return {
      manifest: plan,
      parts,
      evidence,
      previousPublishedAt: ordinary.predecessor.publishedAt,
    };
  });
}
