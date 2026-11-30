import { Schema } from "effect";

export const SearchPageRows = Schema.Tuple([
  Schema.Struct({ nbHits: Schema.Int, hits: Schema.Array(Schema.JsonObject) }),
]);
