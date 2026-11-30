import { expect, test } from "bun:test";
import { Schema } from "effect";
import { SearchSpec } from "./search.ts";
import { wordQuery } from "./word-query.ts";

test("SQ5 matches exact, interior-deletion and leading-deletion lexemes in different ranking tiers", () => {
  expect(wordQuery("sq5", true)).toEqual({
    exact: "sq5:*",
    interior: "(s5:* | sq:*)",
    all: "(sq5:* | s5:* | sq:* | q5:*)",
  });
});

test("short codes and numeric tokens stay precise, and only the final term expands prefixes", () => {
  expect(wordQuery("q5", true).all).toBe("q5:*");
  expect(wordQuery("2017", false).all).toBe("2017");
  expect(wordQuery("audi", false).all).toBe("(audi | adi | aui | aud | udi)");
});

test("equivalent leading and interior edits use the lower typo penalty", () => {
  expect(wordQuery("aab", false)).toEqual({
    exact: "aab",
    interior: "(ab | aa)",
    all: "(aab | ab | aa)",
  });
});

test("bounds the complete search text before expanding terms", () => {
  const spec = {
    makes: [],
    models: [],
    yardNames: [],
    service: null,
    earliestArrival: null,
    minimumYear: null,
    maximumYear: null,
    page: 0,
    hitsPerPage: 1,
  };

  const valid = Schema.is(SearchSpec);
  expect(valid({ ...spec, terms: ["x".repeat(255), "y".repeat(256)] })).toBe(true);
  expect(valid({ ...spec, terms: ["x".repeat(256), "y".repeat(256)] })).toBe(false);
});
