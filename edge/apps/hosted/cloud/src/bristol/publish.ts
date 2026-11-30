import { readBristolClosure } from "@junkyard-index/crawlers/bristol-closure";
import { Effect } from "effect";
import { commitCensus, PublicationConflict } from "../inventory-census/publish.ts";
import { bristolMode, sealBristolPair } from "./paired-document.ts";

export function publishBristol(
  input: { day: string; startedAt: number; digest: string },
  raw: string,
  pairedDocuments?: number,
) {
  const authorized = Effect.gen(function* () {
    if (pairedDocuments !== undefined)
      return yield* sealBristolPair(input.day, input.startedAt, pairedDocuments);

    if ((yield* bristolMode(input.day)) !== "independent")
      return yield* new PublicationConflict({
        message:
          "Bristol is paired or fenced for Vercel fallback. Refusing independent publication.",
      });
  });

  return commitCensus({ source: "alshned", code: "bristol" }, input, authorized, (previous) =>
    readBristolClosure(raw, input.digest, previous),
  );
}
