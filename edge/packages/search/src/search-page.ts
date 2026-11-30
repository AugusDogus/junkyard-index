import { Predicate, Schema } from "effect";

// Validate the JSON tree once, including nested attributes, without rebuilding
// each record before the Worker serializes it.
const Cards = Schema.Json.pipe(
  Schema.refine(
    (value): value is readonly Schema.JsonObject[] =>
      Array.isArray(value) && value.every(Predicate.isObject),
    { expected: "an array of JSON objects" },
  ),
);

export const SearchPageRows = Schema.Tuple([Schema.Struct({ nbHits: Schema.Int, hits: Cards })]);
