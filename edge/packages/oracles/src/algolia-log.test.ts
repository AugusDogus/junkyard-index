import { expect, test } from "bun:test";
import { Schema } from "effect";
import { captureLog, LogsResponse } from "./algolia-log.ts";

const entry = {
  timestamp: "2026-11-30T00:00:00Z",
  sha1: "fixture",
  method: "POST",
  url: "/1/indexes/*/queries?x-algolia-api-key=private",
  query_body: '{"requests":[{"indexName":"vehicles","params":"query=ford"}]}',
  answer_code: "200",
  query_nb_hits: "0",
  processing_time_ms: "3",
  answer: '{"results":[]}',
};

test("retains zero hits as an observed request count and omits transport credentials", () => {
  const captured = captureLog(entry);
  expect(captured.disposition).toBe("replayable");
  expect(captured.requestHitCount).toBe("0");
  expect(JSON.stringify(captured)).not.toContain("private");
});

test("keeps truncated bodies as evidence without treating them as replayable requests", () => {
  const captured = captureLog({ ...entry, query_body: '{"requests":[' });
  expect(captured.disposition).toBe("incomplete-request");
  expect(captured.requestBody).toBe('{"requests":[');
});

test("separates object retrievals, failed searches and missing counts", () => {
  expect(captureLog({ ...entry, url: "/1/indexes/*/objects" }).disposition).toBe("other-endpoint");
  expect(captureLog({ ...entry, answer_code: "429" }).disposition).toBe("unsuccessful");
  expect(captureLog({ ...entry, query_nb_hits: "" }).disposition).toBe("missing-hit-count");
});

test("captures a non-exhaustive request count when the response body is truncated", () => {
  expect(
    captureLog({ ...entry, exhaustive_nb_hits: false, answer: '{"hits":[' })
      .requestExhaustiveNbHits,
  ).toBe(false);
  expect(captureLog(entry).requestExhaustiveNbHits).toBeUndefined();
});

test("retains the size of a truncated batch and omits its user and query identifiers", () => {
  const [log] = Schema.decodeUnknownSync(LogsResponse)(
    JSON.stringify({
      logs: [
        {
          ...entry,
          query_body: '{"requests":[',
          inner_queries: [
            { index_name: "vehicles", user_token: "private-visitor" },
            { index_name: "vehicles", query_id: "private-query" },
          ],
        },
      ],
    }),
  ).logs;

  if (!log) throw new Error("Expected one captured log.");
  const captured = captureLog(log);
  expect(captured.disposition).toBe("incomplete-request");
  expect(captured.observedSubqueryCount).toBe(2);
  expect(JSON.stringify(captured)).not.toContain("private");
  expect(captureLog(entry).observedSubqueryCount).toBeUndefined();
});
