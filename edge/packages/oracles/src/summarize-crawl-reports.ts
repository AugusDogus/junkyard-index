import { Effect, Schema } from "effect";
import { CrawlCapture, summarizeTraffic } from "./crawl-traffic-summary.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [input, output] = process.argv.slice(2);

    if (!input || !output)
      return yield* new CaptureFailed({
        message: "Pass a private crawler capture and a new summary filename.",
      });

    const raw = yield* Effect.tryPromise({
      try: () => Bun.file(input).text(),
      catch: () => new CaptureFailed({ message: "Could not read the private crawler capture." }),
    });

    const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CrawlCapture))(raw, {
      onExcessProperty: "error",
    });

    const summary = yield* summarizeTraffic(capture);

    yield* publishCapture(output, JSON.stringify(summary));
    yield* Effect.logInfo("Summarized crawler dispatches", {
      reports: summary.reports,
      sources: summary.sources,
      hosts: summary.hosts,
      ...summary.totals,
    });
  }),
);
