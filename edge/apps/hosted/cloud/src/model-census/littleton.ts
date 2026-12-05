import { archiveCandidateRunId } from "../publication/archive-run-id.ts";
import { Effect } from "effect";
import { replayLittletonArchive } from "@junkyard-index/crawlers/littleton-archive";
import type { CensusPart, CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { conflict } from "../publication/source-policy.ts";

export function prepareLittletonPublication(
  priorAccepted: number,
  ...archive: Parameters<typeof replayLittletonArchive>
) {
  return Effect.gen(function* () {
    const [release] = archive;
    const { manifest: ordinary, result } = yield* replayLittletonArchive(...archive);

    if (release.candidateRunId !== archiveCandidateRunId("littleton", ordinary.sourceRunId))
      return yield* conflict(
        "Littleton publication must use the candidate run derived from its original run.",
      );

    if (priorAccepted !== ordinary.previous.accepted)
      return yield* conflict("Littleton's private baseline differs from the accepted predecessor.");
    const { yard, vehicles, observedVins, accounting } = result;
    // Every repeated stock is an excluded input row. The ordinary ledger counts
    // only the first occurrence in vehicles_processed and reports zero duplicates.
    const processed = accounting.recordsProcessed - accounting.recordsExcluded;
    const parts: CensusPart[] = [];

    for (let offset = 0; offset < vehicles.length; offset += 500) {
      const batch = vehicles.slice(offset, offset + 500);
      const first = offset === 0;
      const rejected = first ? accounting.recordsRejected : 0;
      const observations = batch.map(({ vin, locationCode }) => ({ vin, locationCode }));

      if (first)
        observations.push(...observedVins.map((vin) => ({ vin, locationCode: yard.code })));
      parts.push({
        ordinal: parts.length,
        yards: first ? [yard] : [],
        vehicles: batch,
        observed: observations,
        raw: batch.length + rejected + (first ? accounting.recordsExcluded : 0),
        processed: batch.length + rejected,
        rejected,
        reportedDuplicates: 0,
      });
    }

    const [first, ...rest] = parts;

    if (!first)
      return yield* conflict("The accepted Littleton census contains no vehicles to stage.");

    const manifest = {
      source: "littleton",
      day: release.day,
      runId: release.candidateRunId,
      closureSha256: release.manifestSha256,
      startedAt: ordinary.startedAt,
      ordinaryClock: ordinary.ordinaryClock,
      priorAccepted,
      priorPublication: {
        sourceRun: ordinary.previous.runId + ":littleton",
        candidateRun: archiveCandidateRunId("littleton", ordinary.previous.runId + ":littleton"),
        publishedAt: ordinary.previous.publishedAt,
      },
      explicitlyObservedVins: observedVins,
      parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
      yards: [{ code: yard.code, disposition: "accepted" }],
      expected: {
        raw: accounting.recordsProcessed,
        processed,
        unique: vehicles.length,
        rejected: accounting.recordsRejected,
        reportedDuplicates: 0,
      },
    } satisfies CensusPlan;

    return {
      manifest,
      parts,
      previousPublishedAt: ordinary.previous.publishedAt,
      evidence: {
        workflowId: release.workflowId,
        deploymentId: release.deploymentId,
        queries: result.queries,
        checkpoints: result.checkpoints.length,
        recordsExcluded: accounting.recordsExcluded,
      },
    };
  });
}
