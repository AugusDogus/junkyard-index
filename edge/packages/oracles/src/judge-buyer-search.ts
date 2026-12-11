import { isDeepStrictEqual } from "node:util";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { candidateSearch } from "./candidate-search.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { parseRecordedRequest } from "./replay-request.ts";

const Corpus = Schema.Array(
  Schema.Struct({
    signature: Schema.String,
    pathname: Schema.String,
    requestBody: Schema.String,
    disposition: Schema.String,
  }),
);

const Grant = Schema.Struct({
  tier: Schema.Literal("free"),
  hiddenSources: Schema.Array(IngestionSource),
  page: Schema.Literal("0"),
  hitsPerPage: Schema.Literal("24"),
  offset: Schema.Literal("0"),
  length: Schema.Literal("24"),
});

const failure = (message: string) => new CaptureFailed({ message });

const read = (path: string) =>
  Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () => failure("Could not read the specified private oracle input."),
  });

await Effect.runPromise(
  Effect.gen(function* () {
    const [corpus, signature, projectedGrant, output] = process.argv.slice(2);

    if (!corpus || !signature || !projectedGrant || !output)
      return yield* failure(
        "Pass the corpus, recorded signature, sanitized production grant and new private output filename.",
      );

    const entries = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Corpus))(
      yield* read(corpus),
    );

    const recorded = entries.find(
      (entry) => entry.disposition === "replayable" && entry.signature === signature,
    );

    if (!recorded) return yield* failure("No complete request matched the specified signature.");

    const grant = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Grant))(
      yield* read(projectedGrant),
    );

    const spec = yield* parseRecordedRequest(recorded.pathname, recorded.requestBody);
    const search = yield* candidateSearch;
    const baseline = yield* search({ ...spec, page: 0, hitsPerPage: 1000 });

    if (
      baseline.hits.length !== baseline.nbHits ||
      new Set(baseline.hits.map((h) => h.objectID)).size !== baseline.nbHits
    )
      return yield* failure(
        "The oracle needs a complete candidate result set with unique VINs that fits on one 1,000-hit page.",
      );
    const shown = baseline.hits.filter((hit) => !grant.hiddenSources.includes(hit.source));
    const control = shown[0]?.source;

    if (!control || shown.length <= 24 || shown.every((hit) => hit.source === control))
      return yield* failure(
        "Choose a query with more than 24 visible vehicles and at least two visible sources.",
      );
    const results = [];

    for (const hiddenSources of [grant.hiddenSources, [...grant.hiddenSources, control]]) {
      const eligible = baseline.hits.filter((hit) => !hiddenSources.includes(hit.source));
      const pages = Math.ceil(eligible.length / 24);

      for (const tier of ["free", "lite", "full"] as const) {
        for (let page = 0; page <= pages; page++) {
          const observed = yield* search(
            { ...spec, page, hitsPerPage: 24 },
            { tier, hiddenSources },
          );

          const offset = tier === "free" ? 0 : page * 24;
          const expected = eligible.slice(offset, offset + 24);
          results.push({
            tier,
            page,
            hiddenSourceCount: hiddenSources.length,
            expectedCount: eligible.length,
            observedCount: observed.nbHits,
            orderedPageMatches: isDeepStrictEqual(observed.hits, expected),
          });
        }
      }
    }

    const differences = results.filter(
      (row) => !row.orderedPageMatches || row.expectedCount !== row.observedCount,
    ).length;

    yield* publishCapture(
      output,
      JSON.stringify({
        signature,
        totalVehicles: baseline.nbHits,
        controlExcluded: shown.filter((hit) => hit.source === control).length,
        differences,
        results,
      }),
    );
    yield* Effect.logInfo("Buyer search replay", { cases: results.length, differences });

    if (differences)
      return yield* failure(
        "Buyer search returned a different count or ordered page from the grant oracle.",
      );
  }),
);
