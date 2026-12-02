import { expect, test } from "bun:test";
import { Effect } from "effect";
import { parseVinTaxonomyCapture } from "./vin-taxonomy-capture.ts";

const header = { source: "vinplus", indexVersion: 12 };

const observation = {
  vin: "1FTPW14506KD19655",
  year: 2006,
  pattern: "v2:1FTPW1456K:2006",
  updatedAt: 100,
  data: { make: "Ford", model: "F-150", year: 2006, trim: null },
};

test("groups observations sharing the same versioned decode", () => {
  const text = [header, observation, { ...observation, vin: "1FTPW14596K123456" }]
    .map((row) => JSON.stringify(row))
    .join("\n");

  const capture = Effect.runSync(parseVinTaxonomyCapture(text));

  expect(capture.targets).toHaveLength(2);
  expect(capture.cache).toEqual([
    { data: observation.data, pattern: observation.pattern, updated_at: 100 },
  ]);
});

test.each([
  { pattern: "v2:1FTPW1456L:2006" },
  { data: { ...observation.data, year: 2007 } },
  { data: { ...observation.data, model: " " } },
])("rejects a mismatched or empty cached identity %#", (change) => {
  const text = [header, { ...observation, ...change }].map((row) => JSON.stringify(row)).join("\n");
  const result = Effect.runSync(Effect.flip(parseVinTaxonomyCapture(text)));

  expect(result.message).toContain("inconsistent cache keys, years");
});
