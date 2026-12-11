import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { Capture, judgeProjection } from "./projection-judge.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const file = process.argv[2];

    if (!file)
      return yield* new CaptureFailed({
        message: "Pass the private projector golden master filename.",
      });

    const input: unknown = yield* Effect.tryPromise({
      try: () => Bun.file(file).json(),
      catch: () => new CaptureFailed({ message: "The golden master could not be read as JSON." }),
    });

    const result = yield* Schema.decodeUnknownEffect(Capture)(input).pipe(
      Effect.flatMap(judgeProjection),
      Effect.mapError((error) =>
        error instanceof CaptureFailed
          ? error
          : new CaptureFailed({ message: "The capture or its raw rows failed schema validation." }),
      ),
    );

    yield* Effect.logInfo("Vehicle projection comparison", result);

    if (result.differences || result.missing || result.unexpected)
      return yield* new CaptureFailed({
        message:
          "Candidate vehicle projections differ from the golden master. Inspect the field counts.",
      });
  }),
);
