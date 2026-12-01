import { expect, test } from "bun:test";
import { recordedFirstHit } from "./recorded-first-hit.ts";

test("reads a complete leading VIN from a truncated single or batch answer", () => {
  const answer = '{"hits":[{"vin":"first-id","model":"unfinished';
  expect(recordedFirstHit("/1/indexes/vehicles/query", answer)).toBe("first-id");
  expect(recordedFirstHit("/1/indexes/*/queries", '{"results":[' + answer)).toBe("first-id");
});

test("skips incomplete IDs, later hits and unrelated fields", () => {
  for (const response of [
    '{"hits":[{"vin":"partial',
    '{"hits":[{},{"vin":"second"}]}',
    '{"metadata":{"hits":[{"vin":"unrelated"}]}}',
    '{"hits":[]}',
  ])
    expect(recordedFirstHit("/1/indexes/vehicles/query", response)).toBeNull();
});
