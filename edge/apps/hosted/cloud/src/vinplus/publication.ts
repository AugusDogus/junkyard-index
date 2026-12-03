import { createHash } from "node:crypto";
import { replayVinplusArchive, VinplusReplay } from "@junkyard-index/crawlers/vinplus-archive";
import { Effect, Schema } from "effect";
import { CensusIdentity, type CensusPart, CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { conflict } from "../publication/source-policy.ts";

export const VinplusPublication = Schema.Struct({
  day: CensusIdentity.fields.day,
  source: Schema.Literal("vinplus"),
  runId: Schema.String.check(Schema.isUUID(4)),
  legacyRunId: Schema.String.check(Schema.isUUID(4)),
  archiveDigest: VinplusReplay.fields.archiveDigest,
  startedAt: VinplusReplay.fields.startedAt,
  ordinaryClock: Schema.Struct({
    commitStartedAt: VinplusReplay.fields.startedAt,
    publishedAt: VinplusReplay.fields.startedAt,
  }),
  pages: Schema.Natural,
  accepted: Schema.Natural,
  recordsProcessed: Schema.Natural,
  recordsRejected: Schema.Natural,
  duplicateVehicles: Schema.Natural,
});

export type VinplusPublication = typeof VinplusPublication.Type;

export const vinplusPublicationIdentity = (release: VinplusPublication): CensusIdentity => ({
  source: release.source,
  day: release.day,
  runId: release.runId,
  closureSha256: createHash("sha256").update(JSON.stringify(release)).digest("hex"),
});

export function prepareVinplusPublication(
  release: VinplusPublication,
  raw: string,
  priorAccepted: number,
) {
  return Effect.gen(function* () {
    if (
      release.runId === release.legacyRunId ||
      new Date(release.startedAt).toISOString().slice(0, 10) !== release.day
    )
      return yield* conflict(
        "VinPlus publication requires the ordinary UTC day and a distinct candidate run.",
      );

    const { commitStartedAt, publishedAt } = release.ordinaryClock;

    if (commitStartedAt < release.startedAt || publishedAt < commitStartedAt)
      return yield* conflict("VinPlus ordinary census and publication clocks are out of order.");

    const result = yield* replayVinplusArchive(
      {
        archiveDigest: release.archiveDigest,
        startedAt: release.startedAt,
        previousAcceptedCount: priorAccepted,
      },
      raw,
    );

    const { recordsProcessed, recordsRejected, duplicateVehicles } = result.accounting;

    if (
      result.controls !== release.pages ||
      result.vehicles.length !== release.accepted ||
      recordsProcessed !== release.recordsProcessed ||
      recordsRejected !== release.recordsRejected ||
      duplicateVehicles !== release.duplicateVehicles
    )
      return yield* conflict(
        "VinPlus native census differs from the accepted ordinary run's accounting.",
      );

    const parts: CensusPart[] = [];

    for (let offset = 0; offset < result.vehicles.length; offset += 500) {
      const first = offset === 0;
      const vehicles = result.vehicles.slice(offset, offset + 500);
      const observed = vehicles.map(({ vin, locationCode }) => ({ vin, locationCode }));
      const processed = vehicles.length + (first ? recordsRejected + duplicateVehicles : 0);

      parts.push({
        ordinal: parts.length,
        yards: first ? result.yards : [],
        vehicles,
        observed: first ? [...observed, ...result.rejectedPresence] : observed,
        processed,
        raw: processed,
        rejected: first ? recordsRejected : 0,
        reportedDuplicates: first ? duplicateVehicles : 0,
      });
    }

    const [first, ...rest] = parts;

    if (!first) return yield* conflict("VinPlus publication contains no staging parts.");

    const yards = yield* Schema.decodeUnknownEffect(CensusPlan.fields.yards)(
      result.yards.map(({ code }) => ({ code, disposition: "accepted" })),
    );

    const manifest = {
      ...vinplusPublicationIdentity(release),
      startedAt: release.startedAt,
      ordinaryClock: release.ordinaryClock,
      explicitlyObservedVins: [...new Set(result.rejectedPresence.map(({ vin }) => vin))].sort(),
      priorAccepted,
      parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
      yards,
      expected: {
        raw: recordsProcessed,
        processed: recordsProcessed,
        rejected: recordsRejected,
        unique: result.vehicles.length,
        reportedDuplicates: duplicateVehicles,
      },
    } satisfies CensusPlan;

    return { manifest, parts, warnings: result.warnings };
  });
}
