import { Schema } from "effect";

export const SearchLogEntry = Schema.Struct({
  timestamp: Schema.String,
  signature: Schema.String,
  disposition: Schema.String,
  pathname: Schema.String,
  requestBody: Schema.String,
  responseBody: Schema.String,
  requestExhaustiveNbHits: Schema.optionalKey(Schema.Boolean),
  requestHitCount: Schema.optional(Schema.String),
});
