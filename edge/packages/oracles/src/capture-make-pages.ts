import { MakeCapture, MakeHistory, MakeRollup } from "@junkyard-index/inventory/make-pages";
import { Effect, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

const Frame = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ rollups: Schema.Array(MakeRollup) }),
    Schema.Struct({ history: MakeHistory }),
  ]),
);

await Effect.runPromise(
  Effect.gen(function* () {
    const output = process.argv[2];

    if (!output)
      return yield* new CaptureFailed({
        message: "Pass a new private make-page capture filename.",
      });

    const read = yield* tursoReader;
    const rollups = [];
    const history = [];
    const frames: string[] = [];

    yield* read(
      `SELECT json_object('rollups',json(data)) FROM inventory_snapshot WHERE key GLOB 'v4:make-models:*'
       UNION ALL SELECT json_object('history',json_array(from_path,to_path)) FROM vehicle_model_redirect
       WHERE from_path NOT GLOB '/cars/*/*'`,
      "make page inventory and URL history",
      (frame) => frames.push(frame),
    );

    for (const frame of frames) {
      const row = yield* Schema.decodeUnknownEffect(Frame)(frame);

      if ("rollups" in row) rollups.push(...row.rollups);
      else history.push(row.history);
    }

    const capture = yield* Schema.decodeUnknownEffect(MakeCapture)({ rollups, history });
    yield* publishCapture(output, JSON.stringify(capture));
    yield* Effect.logInfo("Captured make-page inputs", {
      rollups: rollups.length,
      history: history.length,
    });
  }),
);
