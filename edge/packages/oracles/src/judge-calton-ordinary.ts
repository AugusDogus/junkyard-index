import { Effect, Schema } from "effect";
import { OrdinaryCaltonRuns, caltonOrdinaryTally } from "./calton-ordinary.ts";
import { CrawlCapture } from "./crawl-traffic-summary.ts";
import { CaptureFailed } from "./private-capture.ts";

const objectFields = Schema.Record(Schema.String, Schema.Json);

const rawReport = Schema.StructWithRest(
  Schema.Struct({
    report: Schema.StructWithRest(Schema.Struct({ source: Schema.NonEmptyString }), [objectFields]),
  }),
  [objectFields],
);

const SourceReports = Schema.fromJsonString(
  Schema.Struct({
    ...CrawlCapture.fields,
    reports: Schema.Array(rawReport),
  }),
);

function read(path: string) {
  return Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () =>
      new CaptureFailed({ message: "Unable to read private Calton evidence at " + path }),
  });
}

await Effect.runPromise(
  Effect.gen(function* () {
    const [ledger, reports] = process.argv.slice(2);

    if (!ledger || !reports)
      return yield* new CaptureFailed({
        message: "Pass a private legacy acceptance receipt and retained ordinary crawl reports.",
      });

    const runs = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OrdinaryCaltonRuns))(
      yield* read(ledger),
    );

    const raw = yield* Schema.decodeUnknownEffect(SourceReports)(yield* read(reports));

    const capture = yield* Schema.decodeUnknownEffect(CrawlCapture)({
      ...raw,
      reports: raw.reports.filter(({ report }) => report.source === "calton"),
    });

    const tally = yield* caltonOrdinaryTally(runs, capture);
    console.log(JSON.stringify(tally));
  }),
);
