import { expect, test } from "bun:test";
import { Schema } from "effect";
import { ArchivedLog } from "./shadow-log-page.ts";
import { sanitizedLog, unionLogSlices, LogSlice } from "./hourly-shadow-log.ts";

test("strips identifying request and answer material and keeps multiplicity across captures", () => {
  const id = "1FTPW14596K123456";

  const log = Schema.decodeUnknownSync(ArchivedLog)({
    timestamp: "2026-12-01T01:11:00Z",
    method: "POST",
    pathname: "/1/indexes/*/queries",
    status: "200",
    signature: "private-marker",
    requestBody: JSON.stringify({
      requests: [
        { indexName: "vehicles", hitsPerPage: 24, query: "audi sq5", filters: 'NOT source:"pyp"' },
        {
          indexName: "vehicles",
          query: "private-marker",
          userToken: "private-marker",
          hitsPerPage: 24,
        },
      ],
    }),
    responseBody: JSON.stringify({
      results: [
        {
          nbHits: 1,
          page: 0,
          hitsPerPage: 24,
          hits: [{ objectID: id, vin: id, note: "private-marker" }],
        },
        { hits: [{ objectID: "private-marker" }] },
      ],
    }),
  });

  const row = sanitizedLog(log);
  expect(JSON.stringify(row)).not.toContain("private-marker");
  expect(row.responseBody).toContain(id);
  expect(row.requestBody).toContain("audi sq5");

  const slice = Schema.decodeUnknownSync(LogSlice)({
    from: log.timestamp,
    to: log.timestamp,
    capturedAt: log.timestamp,
    physicalPages: 1,
    archivedRows: 3,
    lowerBracket: null,
    upperBracket: null,
    pageLimitReached: false,
    logs: [row, row],
  });

  expect(unionLogSlices([slice, { ...slice, logs: [row] }])).toHaveLength(2);

  const truncated = sanitizedLog({
    ...log,
    requestBody: '{"requests":[{"private-marker"',
    responseBody: '{"results":[{"hits":[{"vin":"' + id + '","private-marker',
  });

  expect(truncated.requestBody).toBe("");
  expect(truncated.responseBody).toContain(id);
  expect(truncated.responseBody).not.toContain("private-marker");
});
