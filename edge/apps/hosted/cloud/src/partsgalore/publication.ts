import { partsGaloreSnapshot } from "@junkyard-index/crawlers/partsgalore-snapshot";
import { Effect } from "effect";
import { sha256, type NativeArchive } from "../native-archive/body.ts";
import { previousSourceCensus, readSourceCensusPlan } from "../publication/baseline.ts";
import { conflict } from "../publication/source-policy.ts";
import { prepareCatalogSnapshot } from "../single-catalog/publication.ts";
import { type PartsGaloreDemand, partsGaloreEnrollment } from "./day.ts";
import { readPartsGalore } from "./reader.ts";

export function partsGalorePublication<E>(
  demand: typeof PartsGaloreDemand.Type,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return Effect.gen(function* () {
    const enrollment = yield* partsGaloreEnrollment(demand.day);

    if (!enrollment || enrollment.runId !== demand.runId)
      return yield* conflict("Parts Galore publication has no matching enrolled day.");
    const response = yield* readPartsGalore(enrollment, archive);

    if (!response)
      return yield* conflict(
        "Parts Galore has no verified physical response. Prior inventory remains published.",
      );

    const identity = {
      source: "partsgalore" as const,
      day: enrollment.day,
      runId: enrollment.attemptId,
      closureSha256: sha256(
        JSON.stringify([
          response.attemptId,
          response.sha256,
          enrollment.previousRunId,
          enrollment.previousDigest,
        ]),
      ),
    };

    if (!(yield* readSourceCensusPlan(identity))) {
      const prior = yield* previousSourceCensus("partsgalore");

      if (
        prior.runId !== enrollment.previousRunId ||
        prior.digest !== enrollment.previousDigest ||
        prior.publishedAt !== enrollment.previousPublishedAt ||
        prior.accepted !== enrollment.previousAccepted
      )
        return yield* conflict("The Parts Galore native predecessor changed after enrollment.");
    }

    const snapshot = yield* Effect.try({
      try: () =>
        partsGaloreSnapshot(new TextDecoder("utf-8", { fatal: true }).decode(response.bytes)),
      catch: (cause) =>
        conflict("Parts Galore response rejected by the native inventory parser. " + String(cause)),
    });

    const prepared = yield* prepareCatalogSnapshot(snapshot, {
      ...identity,
      startedAt: Date.parse(response.admittedAt),
      priorAccepted: enrollment.previousAccepted,
    });

    return {
      ...prepared,
      evidence: {
        attemptId: response.attemptId,
        originRunId: response.runId,
        bodySha256: response.sha256,
        bytes: response.bytes.length,
        admittedAt: response.admittedAt,
        finishedAt: response.finishedAt,
      },
    };
  });
}
