import { isDeepStrictEqual } from "node:util";
import {
  AlertPreview,
  alertEligible,
  alertPreview,
  previewLimit,
} from "@junkyard-index/search/alert-preview";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { Capture, projectCapture } from "./projection-judge.ts";

const IntentMatch = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThan(0)),
  previewVehicles: Schema.Array(AlertPreview).check(Schema.isMaxLength(previewLimit)),
}).check(Schema.makeFilter((match) => match.count >= match.previewVehicles.length));

const Fixture = Schema.Struct({
  ...Capture.fields,
  alertScan: Schema.Struct({
    matchedCount: Schema.Int,
    completion: Schema.Struct({ status: Schema.Literal("complete") }),
    vehicles: Schema.Array(Schema.JsonObject),
  }),
  recordedIntentMatches: Schema.Array(Schema.Struct({ match: Schema.Unknown })),
});

await Effect.runPromise(
  Effect.gen(function* () {
    const filename = process.argv[2];

    if (!filename)
      return yield* new CaptureFailed({ message: "Pass the private projector and alert fixture." });

    const input: unknown = yield* Effect.tryPromise({
      try: () => Bun.file(filename).json(),
      catch: () => new CaptureFailed({ message: "Could not read the alert fixture." }),
    });

    const run = Effect.gen(function* () {
      const capture = yield* Schema.decodeUnknownEffect(Fixture)(input);
      const cards = yield* projectCapture(capture);
      const eligible = cards.filter(alertEligible);
      const previews = eligible.slice(0, previewLimit).map(alertPreview);

      const matches = yield* Effect.forEach(capture.recordedIntentMatches, ({ match }) =>
        Schema.decodeUnknownEffect(IntentMatch)(match, { onExcessProperty: "error" }),
      );

      const different = !isDeepStrictEqual(previews, capture.alertScan.vehicles);
      yield* Effect.logInfo("Recorded alert scan", {
        projected: cards.length,
        expectedCount: capture.alertScan.matchedCount,
        eligible: eligible.length,
        orderedPreviews: previews.length,
        previewsDiffer: different,
        storedMatches: matches.length,
        storedPreviews: matches.reduce((n, m) => n + m.previewVehicles.length, 0),
      });

      if (
        !matches.length ||
        !previews.length ||
        different ||
        eligible.length !== capture.alertScan.matchedCount
      )
        return yield* new CaptureFailed({
          message: "Alert count, ordered preview fields, or stored match coverage failed.",
        });
    });

    yield* run.pipe(
      Effect.mapError((cause) =>
        cause instanceof CaptureFailed
          ? cause
          : new CaptureFailed({ message: "Private alert fixture failed schema validation." }),
      ),
    );
  }),
);
