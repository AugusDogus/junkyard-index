import { Option, Schema } from "effect";
import { PublicVin } from "./shadow-observation-page.ts";

const response = {
  hits: Schema.Array(Schema.Struct({ objectID: PublicVin })).check(Schema.isMaxLength(1000)),
  nbHits: Schema.Natural,
  exhaustiveNbHits: Schema.optionalKey(Schema.Boolean),
  exhaustive: Schema.optionalKey(Schema.Struct({ nbHits: Schema.optionalKey(Schema.Boolean) })),
};

const paged = Schema.decodeUnknownOption(
  Schema.Struct({
    hits: response.hits,
    nbHits: response.nbHits,
    page: Schema.Natural,
    hitsPerPage: Schema.Natural,
    exhaustiveNbHits: response.exhaustiveNbHits,
    exhaustive: response.exhaustive,
    offset: Schema.optionalKey(Schema.Never),
    length: Schema.optionalKey(Schema.Never),
  }),
);

const first24 = Schema.decodeUnknownOption(
  Schema.Struct({
    ...response,
    hits: response.hits.check(Schema.isMaxLength(24)),
    offset: Schema.Literal(0),
    length: Schema.Literal(24),
    page: Schema.optionalKey(Schema.Never),
    hitsPerPage: Schema.optionalKey(Schema.Never),
  }),
);

export function decodeArchivedAnswer(value: Schema.Json) {
  const offset = first24(value);

  if (Option.isNone(offset)) return paged(value);

  // A complete offset zero, length 24 reply identifies exactly the first page.
  const { offset: page, length: hitsPerPage, ...answer } = offset.value;

  return paged({ ...answer, page, hitsPerPage });
}
