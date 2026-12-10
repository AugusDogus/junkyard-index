import { Effect, Schema } from "effect";
import { row52DispatchDays, Row52Targets } from "./row52-traffic.ts";
import { CrawlCapture, summarizeTraffic } from "./crawl-traffic-summary.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [input, output, row52TargetsFile] = process.argv.slice(2);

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

    let dispatchDays: ReturnType<typeof row52DispatchDays> | undefined;

    if (row52TargetsFile) {
      const targetsJson = yield* Effect.tryPromise({
        try: () => Bun.file(row52TargetsFile).text(),
        catch: () => new CaptureFailed({ message: "Could not read the private Row52 target map." }),
      });

      const targets = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Row52Targets))(
        targetsJson,
        {
          onExcessProperty: "error",
        },
      );

      dispatchDays = row52DispatchDays(capture.reports, targets);
    }

    yield* publishCapture(output, JSON.stringify({ ...summary, row52DispatchDays: dispatchDays }));
    yield* Effect.logInfo("Summarized crawler dispatches", {
      reports: summary.reports,
      sources: summary.sources,
      hosts: summary.hosts,
      ...summary.totals,
    });
  }),
);
