import { replayTritownArchive } from "@junkyard-index/crawlers/tritown-archive";
import { TRITOWN_YARD } from "@junkyard-index/crawlers/tritown-yard";
import { Effect } from "effect";
import type { CensusIdentity, CensusPart, CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { conflict } from "../publication/source-policy.ts";

type Archive = Parameters<typeof replayTritownArchive>;

export const tritownPublicationId = (release: Archive[0]): CensusIdentity => ({
  source: "tritown",
  day: release.day,
  runId: release.candidateRunId,
  closureSha256: release.manifestSha256,
});

export function prepareTritownPublication(priorAccepted: number, ...archive: Archive) {
  return Effect.gen(function* () {
    const [release] = archive;
    const { manifest: ordinary, result } = yield* replayTritownArchive(...archive);

    if (priorAccepted !== ordinary.previous.accepted)
      return yield* conflict(
        "TriTown candidate baseline differs from the accepted ordinary predecessor.",
      );
    const parts: CensusPart[] = [];
    const explicit = result.observedVins.map((vin) => ({ vin, locationCode: TRITOWN_YARD.code }));

    for (let offset = 0; offset < result.vehicles.length; offset += 500) {
      const first = offset === 0;
      const vehicles = result.vehicles.slice(offset, offset + 500);
      const accepted = vehicles.map(({ vin, locationCode }) => ({ vin, locationCode }));
      const rejected = first ? result.accounting.recordsRejected : 0;
      parts.push({
        ordinal: parts.length,
        yards: first ? [TRITOWN_YARD] : [],
        vehicles,
        observed: first ? [...accepted, ...explicit] : accepted,
        raw: vehicles.length + rejected,
        processed: vehicles.length + rejected,
        rejected,
        reportedDuplicates: 0,
      });
    }

    const [first, ...rest] = parts;

    if (!first) return yield* conflict("The accepted TriTown archive contains no native vehicles.");

    const manifest = {
      ...tritownPublicationId(release),
      startedAt: ordinary.startedAt,
      priorAccepted,
      ordinaryClock: ordinary.ordinaryClock,
      explicitlyObservedVins: result.observedVins,
      parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
      yards: [{ code: TRITOWN_YARD.code, disposition: "accepted" }],
      expected: {
        raw: result.accounting.recordsProcessed,
        processed: result.accounting.recordsProcessed,
        rejected: result.accounting.recordsRejected,
        unique: result.vehicles.length,
        reportedDuplicates: 0,
      },
    } satisfies CensusPlan;

    return {
      manifest,
      parts,
      previousPublishedAt: ordinary.previous.publishedAt,
      evidence: result.evidence,
    };
  });
}
