import { Effect, Schema } from "effect";
import { BristolDayEvidence } from "./bristol-day-evidence.ts";
import { closeBristolDay } from "./bristol-day-close.ts";
import { CrawlCapture } from "./crawl-traffic-summary.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

const read = (path: string) =>
  Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () =>
      new CaptureFailed({
        message: "Cannot read private capture. Verify the filename and permissions.",
      }),
  });

await Effect.runPromise(
  Effect.gen(function* () {
    const [ledger, raw, output, ...deployments] = process.argv.slice(2);

    if (
      !ledger ||
      !raw ||
      !output ||
      !deployments.length ||
      deployments.some((d) => !/^dpl_[a-zA-Z0-9]+$/u.test(d))
    )
      return yield* new CaptureFailed({
        message:
          "Pass the source-run receipt, verified Vercel R2 capture, a new private output and the verified producer deployment ID(s).",
      });

    const evidence = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BristolDayEvidence))(
      yield* read(ledger),
      { onExcessProperty: "error" },
    );

    const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CrawlCapture))(
      yield* read(raw),
      { onExcessProperty: "error" },
    );

    const receipt = yield* closeBristolDay(evidence, capture, new Set(deployments));
    yield* publishCapture(output, JSON.stringify(receipt));
    yield* Effect.logInfo("Judged Bristol ordinary day", {
      day: receipt.day,
      host: receipt.host,
      timed: receipt.timed,
      unresolved: receipt.unresolved,
    });

    if (receipt.limits === null) process.exitCode = 1;
  }),
);
