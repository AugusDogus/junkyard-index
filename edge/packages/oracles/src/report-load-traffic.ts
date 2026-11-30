import { Effect, Schema } from "effect";
import { physicalTraffic, TrafficArchive } from "./load-traffic.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [corpus, output] = process.argv.slice(2);

    if (!corpus || !output)
      return yield* new CaptureFailed({
        message: "Supply a private Algolia log archive and a new receipt filename.",
      });

    const input = yield* Effect.tryPromise({
      try: () => Bun.file(corpus).text(),
      catch: () =>
        new CaptureFailed({ message: "Could not read the private Algolia log archive." }),
    });

    const logs = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TrafficArchive))(input);
    const counts = yield* physicalTraffic(logs);
    yield* publishCapture(output, JSON.stringify(counts));
    yield* Effect.logInfo("Archived physical search traffic", counts);
  }),
);
