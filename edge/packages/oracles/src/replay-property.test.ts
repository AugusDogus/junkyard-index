import { expect, test } from "bun:test";
import { Arbitrary, Effect, Schema } from "effect";
import * as fc from "fast-check";
import { parseRecordedRequest } from "./replay-request.ts";

test("facet values round-trip through quoted disjunctions", () => {
  const facet = fc
    .array(fc.constantFrom("A", "1", '"', "\\", " AND ", " OR ", "(", ")", "é"), {
      minLength: 1,
      maxLength: 12,
    })
    .map((parts) => parts.join(""));

  fc.assert(
    fc.property(fc.array(facet, { minLength: 1, maxLength: 12 }), (models) => {
      const atoms = models.map(
        (model) => 'model:"' + model.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"',
      );

      const filters = "(" + atoms.join(" OR ") + ")";

      const spec = Effect.runSync(
        parseRecordedRequest("/1/indexes/vehicles/query", JSON.stringify({ filters })),
      );

      expect(spec.models).toEqual(models);
    }),
    { numRuns: 500, seed: 44361 },
  );
});

test("encoded pagination and numeric bounds reconstruct the recorded request", async () => {
  const page = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }));
  const year = Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 }));

  const generated = Arbitrary.schema(
    Schema.Struct({ page, hitsPerPage: page, minimumYear: year, maximumYear: year }),
  );

  const result = await Effect.runPromise(
    Arbitrary.checkEffect(
      generated,
      (input) =>
        Effect.gen(function* () {
          const params = new URLSearchParams({
            page: String(input.page),
            hitsPerPage: String(input.hitsPerPage),
            numericFilters: JSON.stringify([
              "year>=" + input.minimumYear,
              "year<=" + input.maximumYear,
            ]),
          });

          const value = yield* parseRecordedRequest(
            "/1/indexes/*/queries",
            JSON.stringify({ requests: [{ indexName: "vehicles", params: params.toString() }] }),
          );

          return (
            value.page === input.page &&
            value.hitsPerPage === input.hitsPerPage &&
            value.minimumYear === input.minimumYear &&
            value.maximumYear === input.maximumYear
          );
        }),
      { runs: 500, seed: 44362 },
    ),
  );

  expect(result._tag).toBe("Passed");
});
