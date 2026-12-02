import { ChaseDocuments, runChaseCensus } from "@junkyard-index/crawlers/chasencars-census";
import {
  prepareTulsaDocuments,
  type TulsaDocumentReceipt,
  type TulsaTranscript,
} from "@junkyard-index/crawlers/tulsa-transcript";
import { censusDigest } from "@junkyard-index/crawlers/bristol-archive";
import { Effect } from "effect";
import { commitCensus } from "../inventory-census/publish.ts";

/** Load and verify bounded immutable bodies before taking any inventory locks.
 * Recheck the paired transcript and prior accepted count inside the publication transaction. */
export function publishTulsa<E, R, E2, R2>(
  input: typeof TulsaTranscript.Type,
  load: (receipt: TulsaDocumentReceipt) => Effect.Effect<Uint8Array, E, R>,
  seal: (run: typeof TulsaTranscript.Type) => Effect.Effect<void, E2, R2>,
) {
  return Effect.gen(function* () {
    const { run, documents } = yield* prepareTulsaDocuments(input, load);
    const digest = censusDigest(run);

    return yield* commitCensus(
      { source: "chasencars", code: "tulsa" },
      { day: run.day, startedAt: run.workerStart, digest },
      seal(run),
      (previous) =>
        runChaseCensus(previous).pipe(
          Effect.provideService(ChaseDocuments, documents),
          Effect.map((census) => ({
            yards: census.yards,
            vehicles: census.vehicles,
            // This connector separately reports only rejected and conflicting VINs.
            observedVins: [
              ...new Set([
                ...census.vehicles.map((vehicle) => vehicle.vin),
                ...census.observedVins,
              ]),
            ],
          })),
        ),
    );
  });
}
