import { Option, Schema } from "effect";

const LogEntry = Schema.Struct({
  timestamp: Schema.String,
  sha1: Schema.String,
  method: Schema.String,
  url: Schema.String,
  query_body: Schema.String,
  answer_code: Schema.String,
  inner_queries: Schema.optionalKey(Schema.Array(Schema.Struct({}))),
  exhaustive_nb_hits: Schema.optionalKey(Schema.Boolean),
  query_nb_hits: Schema.optional(Schema.String),
  processing_time_ms: Schema.String,
  answer: Schema.String,
});

export const LogsResponse = Schema.fromJsonString(Schema.Struct({ logs: Schema.Array(LogEntry) }));

const decodeBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

const decodeBatch = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      requests: Schema.Array(Schema.Struct({ indexName: Schema.NonEmptyString })).check(
        Schema.isMinLength(1),
      ),
    }),
  ),
);

const singleSearch = /^\/1\/indexes\/[^/*?]+\/query$/u;
const multiSearch = "/1/indexes/*/queries";

function disposition(entry: typeof LogEntry.Type, pathname: string) {
  if (pathname !== multiSearch && !singleSearch.test(pathname)) return "other-endpoint";

  if (entry.method !== "POST" || entry.answer_code !== "200") return "unsuccessful";

  const body =
    pathname === multiSearch ? decodeBatch(entry.query_body) : decodeBody(entry.query_body);

  if (Option.isNone(body)) return "incomplete-request";

  if (entry.query_nb_hits === undefined || !/^\d+$/u.test(entry.query_nb_hits))
    return "missing-hit-count";

  return "replayable";
}

export function captureLog(entry: typeof LogEntry.Type) {
  const pathname = new URL(entry.url, "https://algolia.invalid").pathname;

  return {
    timestamp: entry.timestamp,
    signature: entry.sha1,
    method: entry.method,
    pathname,
    status: entry.answer_code,
    requestBody: entry.query_body,
    responseBody: entry.answer,
    // Algolia reports this for the outer request, including multi-search.
    requestHitCount: entry.query_nb_hits,
    requestExhaustiveNbHits: entry.exhaustive_nb_hits,
    observedSubqueryCount: entry.inner_queries?.length,
    processingTimeMs: entry.processing_time_ms,
    disposition: disposition(entry, pathname),
  };
}
