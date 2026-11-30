import { isDeepStrictEqual } from "node:util";
import { Option, Schema } from "effect";

const Answer = Schema.Struct({
  nbHits: Schema.Int,
  hits: Schema.Array(Schema.Struct({ objectID: Schema.String })),
});

const Recorded = Schema.Struct({
  ...Answer.fields,
  exhaustive: Schema.optionalKey(Schema.Struct({ nbHits: Schema.optionalKey(Schema.Boolean) })),
  exhaustiveNbHits: Schema.optionalKey(Schema.Boolean),
});

const batch = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ results: Schema.Tuple([Recorded]) })),
);

const single = Schema.decodeUnknownOption(Schema.fromJsonString(Recorded));

export function compareRecordedAnswer(path: string, body: string, candidate: typeof Answer.Type) {
  const result =
    path === "/1/indexes/*/queries" ? Option.map(batch(body), (b) => b.results[0]) : single(body);

  if (Option.isNone(result))
    return {
      orderedIdsMatch: null,
      responseCountMatches: null,
      countPrecision: "unknown",
    } as const;
  const answer = result.value;
  const exhaustive = answer.exhaustive?.nbHits ?? answer.exhaustiveNbHits;

  return {
    orderedIdsMatch: isDeepStrictEqual(
      answer.hits.map((h) => h.objectID),
      candidate.hits.map((h) => h.objectID),
    ),
    responseCountMatches: answer.nbHits === candidate.nbHits,
    countPrecision: exhaustive === undefined ? "unknown" : exhaustive ? "exact" : "estimated",
  } as const;
}
