import { expect, test } from "bun:test";
import { Array as Arr, Effect } from "effect";
import { packedCardV1Fields } from "./packed-card.ts";
import { unpackSearchPage } from "./search-page.ts";

test("packed and ordinary records retain field layout, nulls, order and total hits", async () => {
  const values = packedCardV1Fields.map((key) =>
    key === "_geoloc" ? { lat: 43, lng: -93 } : null,
  );

  const regular = { vin: "legacy", extra: ["custom"], model: null };

  const result = await Effect.runPromise(
    unpackSearchPage([{ nbHits: 23, hits: [regular, values] }]),
  );

  expect(result).toEqual({
    nbHits: 23,
    hits: [regular, Object.fromEntries(Arr.zip(packedCardV1Fields, values))],
  });
  expect(
    await Effect.runPromise(
      Effect.isFailure(unpackSearchPage([{ nbHits: 1, hits: [values.slice(1)] }])),
    ),
  ).toBe(true);
});
