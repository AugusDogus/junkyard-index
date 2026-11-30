import { isDeepStrictEqual } from "node:util";
import { Option, Schema } from "effect";

const Answer = Schema.Struct({
  nbHits: Schema.Int,
  hits: Schema.Array(Schema.Struct({ objectID: Schema.String })),
});

const Recorded = Schema.Struct({
  ...Answer.fields,
  exhaustive: Schema.optionalKey(Schema.Unknown),
  exhaustiveNbHits: Schema.optionalKey(Schema.Unknown),
});

const batch = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ results: Schema.Tuple([Recorded]) })),
);

const single = Schema.decodeUnknownOption(Schema.fromJsonString(Recorded));

const Exhaustive = Schema.Struct({ nbHits: Schema.Boolean });

export function recordedAnswer(path: string, body: string) {
  return path === "/1/indexes/*/queries"
    ? Option.map(batch(body), (b) => b.results[0])
    : single(body);
}

// The request-level flag applies to the single-index or single-query batch
// accepted by parseRecordedRequest. Multi-query batches need per-query evidence.
export function recordedCountPrecision(
  result: Option.Option<typeof Recorded.Type>,
  requestExhaustiveNbHits?: boolean,
) {
  const answer = Option.getOrUndefined(result);

  const responseFlag = Schema.is(Exhaustive)(answer?.exhaustive)
    ? answer.exhaustive.nbHits
    : Schema.is(Schema.Boolean)(answer?.exhaustiveNbHits)
      ? answer.exhaustiveNbHits
      : undefined;

  if (
    responseFlag !== undefined &&
    requestExhaustiveNbHits !== undefined &&
    responseFlag !== requestExhaustiveNbHits
  )
    return "conflicting";

  const flag = responseFlag ?? requestExhaustiveNbHits;

  return flag === undefined ? "unknown" : flag ? "exact" : "estimated";
}

export function compareRecordedAnswer(
  path: string,
  body: string,
  candidate: typeof Answer.Type,
  requestExhaustiveNbHits?: boolean,
) {
  const result = recordedAnswer(path, body);
  const countPrecision = recordedCountPrecision(result, requestExhaustiveNbHits);

  if (Option.isNone(result))
    return { orderedIdsMatch: null, responseCountMatches: null, countPrecision } as const;

  const answer = result.value;

  return {
    orderedIdsMatch: isDeepStrictEqual(
      answer.hits.map((h) => h.objectID),
      candidate.hits.map((h) => h.objectID),
    ),
    responseCountMatches: answer.nbHits === candidate.nbHits,
    countPrecision,
  } as const;
}
