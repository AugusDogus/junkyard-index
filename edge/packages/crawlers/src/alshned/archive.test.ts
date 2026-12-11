import { expect, test } from "bun:test";
import { censusDigest } from "./archive.ts";

test("checkpoint object order leaves the digest stable and vehicle order remains significant", () => {
  const vehicles = [
    { vin: "one", color: "Red" },
    { vin: "two", color: "Blue" },
  ];

  expect(censusDigest({ vehicles, count: 2 })).toBe(
    censusDigest({
      count: 2,
      vehicles: [
        { color: "Red", vin: "one" },
        { color: "Blue", vin: "two" },
      ],
    }),
  );
  expect(censusDigest(vehicles)).not.toBe(censusDigest(vehicles.toReversed()));
});
