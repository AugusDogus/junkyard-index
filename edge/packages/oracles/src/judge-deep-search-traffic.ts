import { Effect, Schema } from "effect";
import { DeepSearchTraffic } from "./deep-search-traffic.ts";
import { CaptureFailed } from "./private-capture.ts";

function read(path: string) {
  return Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () => new CaptureFailed({ message: "A private Algolia capture could not be read." }),
  });
}

await Effect.runPromise(
  Effect.gen(function* () {
    const [corpusPath, headerPath, day] = process.argv.slice(2);

    if (!corpusPath || !headerPath || !day)
      return yield* new CaptureFailed({
        message: "Pass the private log corpus, the separate daily header capture and its UTC date.",
      });

    const input = yield* Effect.all({ corpus: read(corpusPath), headers: read(headerPath) });

    const { corpus, headers } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        corpus: Schema.fromJsonString(Schema.Array(DeepSearchTraffic.CorpusEntry)),
        headers: Schema.fromJsonString(Schema.Array(DeepSearchTraffic.HeaderEntry)),
      }),
    )(input).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "The private corpus or header capture is missing required fields. Check the capture format.",
          }),
      ),
    );

    const result = yield* DeepSearchTraffic.judge(corpus, headers, day);
    yield* Effect.logInfo("Corroborated historical deep search requests", result);
  }),
);
