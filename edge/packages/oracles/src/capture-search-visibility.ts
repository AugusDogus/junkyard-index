import { VisibilityCapture } from "@junkyard-index/inventory/source-visibility";
import { Effect, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { sourceVisibilityFields } from "./source-visibility-fields.ts";
import { tursoReader } from "./turso-cursor.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const filename = process.argv[2];

    if (!filename)
      return yield* new CaptureFailed({
        message: "Pass a new private source visibility filename.",
      });
    const read = yield* tursoReader;
    const frames: string[] = [];
    yield* read(
      `SELECT json_object('capturedAt',CAST(round(unixepoch('subsec')*1000) AS INTEGER),${sourceVisibilityFields})`,
      "source visibility",
      (text) => frames.push(text),
    );

    const [capture] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.fromJsonString(VisibilityCapture)]),
    )(frames);

    yield* publishCapture(filename, JSON.stringify(capture));
    yield* Effect.logInfo("Captured source visibility", {
      publications: capture.publications.length,
    });
  }),
);
