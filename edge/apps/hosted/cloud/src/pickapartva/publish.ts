import { Effect, Schema } from "effect";
import { type NativeArchive, sha256 } from "../native-archive/body.ts";
import { digest } from "../native-archive/contract.ts";
import { CensusPlan } from "../publication/contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { conflict } from "../publication/source-policy.ts";
import {
  archivedPickapartvaDocument,
  matchPickapartvaClosure,
  PickapartvaAcceptance,
  PickapartvaManifest,
} from "./closure.ts";

const strict = { onExcessProperty: "error" } as const;

export function publishPickapartvaDay<E>(
  acceptedPin: string,
  manifestPin: string,
  acceptedBytes: Uint8Array,
  manifestBytes: Uint8Array,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return Effect.gen(function* () {
    if (
      !Schema.is(digest)(acceptedPin) ||
      !Schema.is(digest)(manifestPin) ||
      acceptedBytes.length > 32_768 ||
      manifestBytes.length > 8_388_608 ||
      sha256(acceptedBytes) !== acceptedPin ||
      sha256(manifestBytes) !== manifestPin
    )
      return yield* conflict("Pick-A-Part VA archive or independent acceptance digest differs.");

    const decode = (bytes: Uint8Array) =>
      Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => conflict("Pick-A-Part VA closure contains malformed UTF-8."),
      });

    const acceptance = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(PickapartvaAcceptance),
    )(yield* decode(acceptedBytes), strict);

    const closure = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PickapartvaManifest))(
      yield* decode(manifestBytes),
      strict,
    );

    const { source, day, runId, startedAt, commitStartedAt, publishedAt } = acceptance;
    const identity = { source, day, runId, closureSha256: manifestPin };

    const { parts } = yield* matchPickapartvaClosure(closure, acceptance, (doc) =>
      archivedPickapartvaDocument(acceptance, doc, archive),
    );

    const yards = yield* Schema.decodeUnknownEffect(CensusPlan.fields.yards)(
      acceptance.yards.map((yard) => ({ code: yard.code, disposition: "accepted" as const })),
    );

    const previous = yield* readSourceCensusPlan(identity);
    const priorAccepted = previous?.priorAccepted ?? (yield* scopedSourcePrior(source, yards));

    const plan = yield* Schema.decodeUnknownEffect(CensusPlan)(
      {
        ...identity,
        startedAt,
        ordinaryClock: { commitStartedAt, publishedAt },
        priorAccepted,
        yards,
        parts: parts.map(censusPartDigest),
        expected: {
          raw: acceptance.processed,
          processed: acceptance.processed,
          rejected: acceptance.rejected,
          unique: acceptance.unique,
          reportedDuplicates: acceptance.duplicates,
        },
      },
      strict,
    );

    yield* openSourceCensus(plan);

    for (const part of parts) yield* stageSourceCensusPart(identity, part);

    return yield* publishSourceCensus(identity);
  });
}
