import { expect, test } from "bun:test";
import { Effect } from "effect";
import { compareRecords } from "./projection-judge.ts";

test("compares every field by identity, preserving array order and missing fields", () => {
  const left = [
    { objectID: "a", aliases: ["a", "b"], previous: null, geo: { lat: 5, lng: 3 } },
    { objectID: "b" },
  ];

  const right = [
    { objectID: "c" },
    { objectID: "a", aliases: ["b", "a"], next: null, geo: { lng: 3, lat: 5 } },
  ];

  expect(Effect.runSync(compareRecords(left, right))).toEqual({
    expected: 2,
    actual: 2,
    comparedFields: 5,
    missing: 1,
    unexpected: 1,
    differences: 3,
    fieldDifferences: { aliases: 1, previous: 1, next: 1 },
  });
});

test("rejects duplicate identities on either side", () => {
  const repeated = [{ objectID: "a" }, { objectID: "a" }];

  for (const effect of [compareRecords(repeated, []), compareRecords([], repeated)])
    expect(Effect.runSyncExit(effect)._tag).toBe("Failure");
});
