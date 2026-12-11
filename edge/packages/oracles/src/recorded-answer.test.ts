import { expect, test } from "bun:test";
import { compareRecordedAnswer } from "./recorded-answer.ts";

const hits = [{ objectID: "fixture-1" }];

test("a count discrepancy preserves an independently matching ordered page", () => {
  const recorded = JSON.stringify({
    hits,
    nbHits: 50,
    exhaustive: { nbHits: false },
    exhaustiveNbHits: true,
  });

  expect(
    compareRecordedAnswer("/1/indexes/vehicles/query", recorded, { hits, nbHits: 49 }),
  ).toEqual({
    orderedIdsMatch: true,
    responseCountMatches: false,
    countPrecision: "estimated",
  });
});

test("the legacy count flag is independent of batch page order", () => {
  const recorded = JSON.stringify({
    results: [{ hits: [...hits, { objectID: "fixture-2" }], nbHits: 2, exhaustiveNbHits: true }],
  });

  expect(
    compareRecordedAnswer("/1/indexes/*/queries", recorded, {
      hits: [{ objectID: "fixture-2" }, ...hits],
      nbHits: 2,
    }),
  ).toEqual({
    orderedIdsMatch: false,
    responseCountMatches: true,
    countPrecision: "exact",
  });
});

test("a missing precision flag and a truncated answer retain distinct evidence", () => {
  const observed = { hits: [], nbHits: 0 };
  expect(
    compareRecordedAnswer("/1/indexes/vehicles/query", JSON.stringify(observed), observed),
  ).toEqual({
    orderedIdsMatch: true,
    responseCountMatches: true,
    countPrecision: "unknown",
  });
  expect(compareRecordedAnswer("/1/indexes/vehicles/query", '{"hits":[', observed)).toEqual({
    orderedIdsMatch: null,
    responseCountMatches: null,
    countPrecision: "unknown",
  });
});

test("unrecognized precision metadata still compares complete counts and ordered IDs", () => {
  const candidate = { hits, nbHits: 1 };
  const body = JSON.stringify({ ...candidate, exhaustive: false, exhaustiveNbHits: "unknown" });
  expect(compareRecordedAnswer("/1/indexes/vehicles/query", body, candidate)).toEqual({
    orderedIdsMatch: true,
    responseCountMatches: true,
    countPrecision: "unknown",
  });
});

test("request-level precision survives a truncated answer and conflicting flags remain visible", () => {
  const candidate = { hits, nbHits: 1 };
  expect(compareRecordedAnswer("/1/indexes/vehicles/query", '{"hits":[', candidate, false)).toEqual(
    {
      orderedIdsMatch: null,
      responseCountMatches: null,
      countPrecision: "estimated",
    },
  );
  const body = JSON.stringify({ ...candidate, exhaustive: { nbHits: true } });
  expect(
    compareRecordedAnswer("/1/indexes/vehicles/query", body, candidate, false).countPrecision,
  ).toBe("conflicting");
});
