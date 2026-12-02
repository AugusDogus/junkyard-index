import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { buyerBounds, projectLogPage, finishLogSlice } from "./search-hour-log";

const { from, to, eligible } = buyerBounds(0);
const vin = "1FTEW1EG0JFA12345";
const row = {
  timestamp: new Date(from).toISOString().replace("Z", "456Z"),
  sha1: "upstream-token-fake",
  method: "POST",
  url: "/1/indexes/*/queries?secret=private-url",
  answer_code: "200",
  query_body: JSON.stringify({
    strategy: "none",
    requests: [
      {
        indexName: "vehicles",
        params: new URLSearchParams({
          query: "ford",
          hitsPerPage: "24",
          filters: 'make:"Ford" AND NOT source:"pyp"',
        }).toString(),
      },
      { indexName: "vehicles", query: "private-query", hitsPerPage: 24 },
      { indexName: "vehicles", type: "facet", facetQuery: "private-facet" },
    ],
  }),
  answer: JSON.stringify({
    results: [
      {
        page: 0,
        hitsPerPage: 24,
        nbHits: 1,
        hits: [{ objectID: vin, vin, email: "private-email" }],
        exhaustive: { nbHits: false, "private-extra": true },
      },
      { hits: [{ objectID: "private-stock" }] },
      { token: "private-value" },
    ],
  }),
  inner_queries: [{}, {}, {}],
  query_nb_hits: "1",
  exhaustive_nb_hits: false,
  headers: "private-header",
  userToken: "private-account",
};
test("projects reviewed panel requests, public VIN order and precision without private fields", () => {
  const page = projectLogPage({ logs: [row, row] }, 0, eligible);
  expect(page.rows).toBe(2);
  expect(page.within).toHaveLength(2);
  expect(page.within[0]).toMatchObject({
    timestamp: new Date(from).toISOString(),
    signature: createHash("sha256").update(row.sha1).digest("hex"),
    method: "POST",
    status: "200",
    requestHitCount: "1",
    observedSubqueryCount: 3,
    requestExhaustiveNbHits: false,
  });
  expect(JSON.parse(page.within[0]?.requestBody ?? "null")).toEqual({
    requests: [
      {
        indexName: "vehicles",
        query: "ford",
        hitsPerPage: 24,
        filters: 'make:"Ford" AND NOT source:"pyp"',
      },
      { indexName: "omitted" },
      { indexName: "omitted" },
    ],
  });
  expect(JSON.parse(page.within[0]?.responseBody ?? "null")).toEqual({
    results: [
      {
        page: 0,
        hitsPerPage: 24,
        nbHits: 1,
        hits: [{ objectID: vin }],
        exhaustive: { nbHits: false },
      },
      {},
      {},
    ],
  });
  expect(JSON.stringify(page)).not.toContain("private");
  expect(JSON.stringify(page)).not.toContain(row.sha1);
});
test("retains only the public first VIN of a physically clipped answer", () => {
  const first = '{"results":[{"hits":[{"vin":"' + vin + '",';
  const p = projectLogPage(
    {
      logs: [
        { ...row, answer: first + '"secret":"private clipped' },
        { ...row, answer: row.answer, method: "GET" },
      ],
    },
    0,
    eligible,
  );
  expect(p.within[0]?.responseBody).toBe(first);
  expect(p.within[1]).toMatchObject({
    method: "OTHER",
    status: "other",
    pathname: "/other",
    requestBody: "",
    responseBody: "",
  });
  expect(JSON.stringify(p)).not.toContain("private");
  expect(() =>
    projectLogPage(
      {
        logs: [
          {
            ...row,
            answer: JSON.stringify({
              results: Array.from({ length: 65 }, () => ({})),
            }),
          },
        ],
      },
      0,
      eligible,
    ),
  ).toThrow();
  expect(() =>
    projectLogPage(
      { logs: [{ ...row, timestamp: new Date(eligible + 1).toISOString() }] },
      0,
      eligible,
    ),
  ).toThrow();
});
test("preserves multiplicity, closest archive brackets and exhausted pagination", () => {
  const at = (t: number) => ({ ...row, timestamp: new Date(t).toISOString() });
  const first = projectLogPage(
    { logs: [at(to + 1), at(to), at(from), at(from)] },
    0,
    eligible,
  );
  const second = projectLogPage(
    { logs: [at(from - 1), at(from - 2)] },
    0,
    eligible,
  );
  const slice = finishLogSlice(0, [first, second], eligible);
  expect(slice).toMatchObject({
    lowerBracket: at(from - 1).timestamp,
    upperBracket: at(to).timestamp,
    physicalPages: 2,
    archivedRows: 6,
    pageLimitReached: false,
  });
  expect(slice.logs.map((r) => r.timestamp)).toEqual([
    at(from).timestamp,
    at(from).timestamp,
    at(from - 1).timestamp,
    at(to).timestamp,
  ]);
  const full = projectLogPage(
    { logs: Array.from({ length: 1000 }, () => at(to)) },
    0,
    eligible,
  );
  expect(finishLogSlice(0, [full, full, full], eligible)).toMatchObject({
    lowerBracket: null,
    archivedRows: 3000,
    pageLimitReached: true,
  });
});

test("archives a complete first-24 offset answer without expanding the receipt format", () => {
  const offset = {
    offset: 0,
    length: 24,
    nbHits: 1,
    hits: [{ objectID: vin, email: "private-email" }],
    exhaustive: { nbHits: false },
  };
  const one = (answer: unknown) =>
    projectLogPage(
      {
        logs: [
          { ...row, answer: JSON.stringify({ results: [answer, {}, {}] }) },
        ],
      },
      0,
      eligible,
    ).within[0];

  const physical = one(offset);
  expect(physical?.responseBody).toBe(
    projectLogPage({ logs: [row] }, 0, eligible).within[0]?.responseBody,
  );
  expect(physical?.responseBody).not.toContain("private");
  for (const other of [
    { ...offset, offset: 24 },
    { ...offset, length: 25 },
    { ...offset, page: 0, hitsPerPage: 24 },
  ])
    expect(one(other)?.responseBody).toBe('{"results":[{},{},{}]}');
});
