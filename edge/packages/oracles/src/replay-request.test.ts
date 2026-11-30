import { expect, test } from "bun:test";
import { Effect } from "effect";
import { parseRecordedRequest } from "./replay-request.ts";

const parse = (filters: string) =>
  parseRecordedRequest("/1/indexes/vehicles/query", JSON.stringify({ filters }));

test("preserves quoted operators, escaped quotes, and OR groups", () => {
  expect(
    Effect.runSync(
      parse(
        'locationName:"Parts AND More" AND (model:"Series \\"A\\"" OR model:"Other") AND availableDateTs >= 50',
      ),
    ),
  ).toMatchObject({
    yardNames: ["Parts AND More"],
    models: ['Series "A"', "Other"],
    earliestArrival: 50,
  });
});

test("rejects unsupported filters instead of dropping constraints", () => {
  for (const filter of [
    'make:"Ford" OR make:"Audi"',
    'make:"Ford" AND ',
    '(make:"Ford" OR model:"Ford")',
    "firstSeenAt > 5",
  ])
    expect(Effect.runSyncExit(parse(filter))._tag).toBe("Failure");
});
