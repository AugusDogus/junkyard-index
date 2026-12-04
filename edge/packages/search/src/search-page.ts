import { Array as Arr, Effect, flow, Predicate, Schema } from "effect";
import { packedCardV1Fields } from "./packed-card.ts";

// Validate the JSON tree once, including nested attributes, without rebuilding
// each record before the Worker serializes it.
const Cards = Schema.Json.pipe(
  Schema.refine(
    (value): value is readonly Schema.JsonObject[] =>
      Array.isArray(value) && value.every(Predicate.isObject),
    { expected: "an array of JSON objects" },
  ),
);

const SearchPage = Schema.Struct({ nbHits: Schema.Int, hits: Cards });
export const SearchPageRows = Schema.Tuple([SearchPage]);

export const GuestPageRows = Schema.Tuple([
  Schema.Struct({ ...SearchPage.fields, extraFullServiceCount: Schema.Int }),
]);

const isFieldList = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value);

const PackedHits = Schema.Json.pipe(
  Schema.refine(
    (value): value is readonly (Schema.JsonObject | Schema.JsonArray)[] =>
      Array.isArray(value) &&
      value.every(
        (hit) =>
          Predicate.isObject(hit) || (isFieldList(hit) && hit.length === packedCardV1Fields.length),
      ),
    { expected: "search cards or version 1 packed fields" },
  ),
);

const PackedRows = Schema.Tuple([Schema.Struct({ nbHits: Schema.Int, hits: PackedHits })]);

export const unpackSearchPage = flow(
  Schema.decodeUnknownEffect(PackedRows),
  Effect.map(([page]) => {
    const hits = page.hits.map((hit): Schema.JsonObject => {
      if (!isFieldList(hit)) return hit;

      return Object.fromEntries(Arr.zip(packedCardV1Fields, hit));
    });

    return { nbHits: page.nbHits, hits };
  }),
);
