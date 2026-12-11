import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

const Entry = Schema.Struct({
  timestamp: Schema.String,
  signature: Schema.String,
  disposition: Schema.String,
  pathname: Schema.String,
  requestBody: Schema.String,
});

export type RecordedSearchEntry = typeof Entry.Type;

export function readRecordedSearches(corpus: string) {
  return Effect.gen(function* () {
    const input = yield* Effect.tryPromise({
      try: () => Bun.file(corpus).text(),
      catch: () => new CaptureFailed({ message: "Could not read the private corpus." }),
    });

    const logs = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Entry)))(
      input,
    ).pipe(
      Effect.mapError(
        () => new CaptureFailed({ message: "The private corpus has an invalid format." }),
      ),
    );

    const eligible = logs.filter((entry) => entry.disposition === "replayable");

    if (!eligible.length)
      return yield* new CaptureFailed({ message: "The corpus contains zero replayable requests." });

    return { entries: logs.length, eligible };
  });
}
