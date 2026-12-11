import { SearchUrl, RouterSearch } from "@junkyard-index/search/url";
import { Effect, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { CaptureFailed } from "./private-capture.ts";

const positive = Schema.Int.check(Schema.isGreaterThan(0));

const Capture = Schema.Struct({
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
  pages: positive,
  knownYards: Schema.Array(Schema.String),
  records: Schema.NonEmptyArray(
    Schema.Struct({
      href: Schema.NonEmptyString,
      occurrences: positive,
      parsed: Schema.Json,
      canonical: Schema.NonEmptyString,
    }),
  ),
});

await Effect.runPromise(
  Effect.gen(function* () {
    const path = process.argv[2];

    if (!path)
      return yield* new CaptureFailed({ message: "Pass the private search URL golden capture." });

    const text = yield* Effect.tryPromise({
      try: () => Bun.file(path).text(),
      catch: () =>
        new CaptureFailed({ message: "The search URL golden capture could not be read." }),
    });

    const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Capture))(text).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message: "Invalid search URL golden capture. Rebuild it from the production archive.",
          }),
      ),
    );

    let links = 0;

    for (const [index, record] of capture.records.entries()) {
      const url = new URL(record.href, "https://junkyardindex.com");

      if (url.origin !== "https://junkyardindex.com" || url.pathname !== "/search")
        return yield* new CaptureFailed({
          message: "Archive includes a destination outside the production search route.",
        });
      const parsed = SearchUrl.parse(url.searchParams, capture.knownYards);

      const routed = SearchUrl.parse(
        new URLSearchParams(RouterSearch.stringify(RouterSearch.parse(url.search))),
        capture.knownYards,
      );

      if (
        !isDeepStrictEqual(parsed, record.parsed) ||
        !isDeepStrictEqual(routed, record.parsed) ||
        SearchUrl.format("/search", parsed) !== record.canonical
      )
        return yield* new CaptureFailed({
          message: `Search link ${index + 1} differs from its production state or canonical URL. Inspect that record in the private capture.`,
        });
      links += record.occurrences;
    }

    yield* Effect.logInfo("Production search links matched", {
      pages: capture.pages,
      distinct: capture.records.length,
      links,
    });
  }),
);
