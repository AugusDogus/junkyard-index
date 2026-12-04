import {
  type SingleCatalogRelease,
  replaySingleCatalogOrdinary,
} from "@junkyard-index/crawlers/single-catalog-ordinary";
import { Effect } from "effect";
import type { CensusIdentity, CensusPart, CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { conflict, sourceQuality } from "../publication/source-policy.ts";

export const singleCatalogPublicationIdentity = (
  release: SingleCatalogRelease,
): CensusIdentity => ({
  source: release.source,
  day: release.day,
  runId: release.candidateRunId,
  closureSha256: release.manifestSha256,
});

export function prepareSingleCatalogPublication(
  priorAccepted: number,
  ...archive: Parameters<typeof replaySingleCatalogOrdinary>
) {
  return Effect.gen(function* () {
    const [release] = archive;
    const { manifest: ordinary, snapshot } = yield* replaySingleCatalogOrdinary(...archive);

    if (priorAccepted !== ordinary.predecessor.accepted)
      return yield* conflict(
        "The accepted ordinary predecessor differs from the candidate baseline.",
      );

    const prepared = yield* prepareCatalogSnapshot(snapshot, {
      ...singleCatalogPublicationIdentity(release),
      startedAt: ordinary.startedAt,
      ordinaryClock: ordinary.ordinaryClock,
      priorAccepted,
    });

    return {
      ...prepared,
      previousPublishedAt: ordinary.predecessor.publishedAt,
      evidence: { requests: 1, bytes: ordinary.document.bytes },
    };
  });
}

export function prepareCatalogSnapshot(
  snapshot: Effect.Success<ReturnType<typeof replaySingleCatalogOrdinary>>["snapshot"],
  run: Pick<
    CensusPlan,
    "source" | "day" | "runId" | "closureSha256" | "startedAt" | "ordinaryClock" | "priorAccepted"
  >,
) {
  return Effect.gen(function* () {
    const { yard, vehicles, observedVins, accounting } = snapshot;
    const accepted = new Set(vehicles.map(({ vin }) => vin));

    const preserved = observedVins.flatMap((vin) =>
      accepted.has(vin) ? [] : [{ vin, locationCode: yard.code }],
    );

    const parts: CensusPart[] = [];
    const { processed, rejected, duplicates } = accounting;

    for (let offset = 0; offset < vehicles.length; offset += 500) {
      const batch = vehicles.slice(offset, offset + 500);
      const first = offset === 0;
      const observed = batch.map(({ vin, locationCode }) => ({ vin, locationCode }));
      const rows = batch.length + (first ? rejected + duplicates : 0);

      parts.push({
        ordinal: parts.length,
        yards: first ? [yard] : [],
        vehicles: batch,
        observed: first ? [...observed, ...preserved] : observed,
        raw: rows,
        processed: rows,
        rejected: first ? rejected : 0,
        reportedDuplicates: first ? duplicates : 0,
      });
    }

    const [first, ...rest] = parts;

    if (!first) return yield* conflict("The verified catalog has no staging parts.");

    const base = {
      ...run,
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

    const manifest =
      run.source === "partsgalore"
        ? { ...base, explicitlyObservedVins: observedVins.toSorted() }
        : base;

    const quality = sourceQuality(manifest, null);

    if (quality) return yield* conflict(quality);

    return { manifest, parts };
  });
}
