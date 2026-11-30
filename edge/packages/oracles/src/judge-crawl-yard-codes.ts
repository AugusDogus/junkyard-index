import { isDeepStrictEqual } from "node:util";
import { CrawlReport } from "@junkyard-index/crawl-evidence";
import { Effect, Schema } from "effect";
import { CrawlCapture } from "./crawl-traffic-summary.ts";
import { CaptureFailed } from "./private-capture.ts";

const counts = Schema.Array(
  Schema.Struct({
    source: Schema.NonEmptyString,
    code: Schema.NonEmptyString,
    count: Schema.Natural,
  }),
).check(Schema.isMinLength(1));

const fail = (message: string) => new CaptureFailed({ message });

const read = (file: string) =>
  Effect.tryPromise({
    try: () => Bun.file(file).text(),
    catch: () => fail("Could not read the supplied private JSON input."),
  });

await Effect.runPromise(
  Effect.gen(function* () {
    const [reportFile, countFile] = process.argv.slice(2);

    if (!reportFile || !countFile)
      return yield* fail(
        "Pass a private crawl-report capture and the reconciled source/yard counts.",
      );
    const raw = yield* read(reportFile);

    const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CrawlCapture))(raw, {
      onExcessProperty: "error",
    });

    if (!isDeepStrictEqual(JSON.parse(raw), capture) || capture.reports.length === 0)
      return yield* fail("The report capture was empty or its content changed during decoding.");

    const yards = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(counts))(
      yield* read(countFile),
      { onExcessProperty: "error" },
    );

    const decode = Schema.decodeUnknownEffect(CrawlReport, { onExcessProperty: "error" });
    const seen = new Set<string>();

    for (const { source, code } of yards) {
      const key = JSON.stringify([source, code]);

      if (seen.has(key))
        return yield* fail("The reconciled yard counts contain a duplicate source/yard key.");
      seen.add(key);

      const input = {
        id: "67184224-6623-4f97-9a79-9ef44470cfc8",
        source,
        stack: "vercel",
        rows: [
          {
            utcDay: 1,
            host: "fixture.invalid",
            transport: "http",
            yard: code,
            outcome: { kind: "unanswered" },
            count: 1,
          },
        ],
      };

      if (!isDeepStrictEqual(input, yield* decode(input)))
        return yield* fail("The collector changed a source or yard code during decoding.");
    }

    yield* Effect.logInfo("Verified historical reports and exact publishing yard codes", {
      archivedReports: capture.reports.length,
      sourceYardPairs: seen.size,
    });
  }),
);
