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

export function compareRecordedAnswer(path: string, body: string, candidate: typeof Answer.Type) {
  const result = recordedAnswer(path, body);

  if (Option.isNone(result))
    return {
      orderedIdsMatch: null,
      responseCountMatches: null,
      countPrecision: "unknown",
    } as const;
  const answer = result.value;

  const exhaustive = Schema.is(Exhaustive)(answer.exhaustive)
    ? answer.exhaustive.nbHits
    : Schema.is(Schema.Boolean)(answer.exhaustiveNbHits)
      ? answer.exhaustiveNbHits
      : null;

  return {
    orderedIdsMatch: isDeepStrictEqual(
      answer.hits.map((h) => h.objectID),
      candidate.hits.map((h) => h.objectID),
    ),
    responseCountMatches: answer.nbHits === candidate.nbHits,
    countPrecision: exhaustive === null ? "unknown" : exhaustive ? "exact" : "estimated",
  } as const;
}
