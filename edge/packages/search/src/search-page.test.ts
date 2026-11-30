import { expect, test } from "bun:test";
import { Schema } from "effect";
import { SearchPageRows } from "./search-page.ts";

const decode = Schema.decodeUnknownSync(SearchPageRows);

test("keeps arbitrary card attributes, nested JSON and the page order", () => {
  const rows: typeof SearchPageRows.Type = [
    {
      nbHits: 431,
      hits: [
        { objectID: "B", options: { label: "4×4", flags: [false, null, 2] } },
        { objectID: "A", title: 'quoted "text"', photo: null },
      ],
    },
  ];

  expect(decode(rows)).toEqual(rows);
  expect(decode([{ nbHits: 431, hits: [] }])).toEqual([{ nbHits: 431, hits: [] }]);
});

test("rejects malformed result rows, non-object cards and non-JSON attributes", () => {
  for (const rows of [
    [],
    [
      { nbHits: 0, hits: [] },
      { nbHits: 0, hits: [] },
    ],
    [{ nbHits: "2", hits: [] }],
    [{ nbHits: 1, hits: {} }],
    ...[null, "card", 1, [], { specs: { distance: Infinity } }].map((hit) => [
      { nbHits: 1, hits: [hit] },
    ]),
  ]) {
    expect(() => decode(rows)).toThrow();
  }
});
