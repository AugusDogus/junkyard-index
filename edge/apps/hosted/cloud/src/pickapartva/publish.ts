import { Effect, Schema } from "effect";
import type { NativeArchive } from "../native-archive/body.ts";
import { CensusPlan } from "../publication/contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { preparePickapartvaDay } from "./prepare.ts";

const strict = { onExcessProperty: "error" } as const;

export function publishPickapartvaDay<E>(
  acceptedPin: string,
  manifestPin: string,
  acceptedBytes: Uint8Array,
  manifestBytes: Uint8Array,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return Effect.gen(function* () {
    const prepared = yield* preparePickapartvaDay(
      acceptedPin,
      manifestPin,
      acceptedBytes,
      manifestBytes,
      archive,
    );
    return yield* publishPreparedPickapartvaDay(prepared);
  });
}

function publishPreparedPickapartvaDay(
  prepared: Effect.Success<ReturnType<typeof preparePickapartvaDay>>,
) {
  return Effect.gen(function* () {
    const { acceptance, parts, closureSha256 } = prepared;
    const { source, day, runId, startedAt, commitStartedAt, publishedAt } = acceptance;
    const identity = { source, day, runId, closureSha256 };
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
