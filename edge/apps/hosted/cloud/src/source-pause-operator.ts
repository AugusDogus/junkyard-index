import { PgClient } from "@effect/sql-pg";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { SourcePauseCapture } from "@junkyard-index/inventory/source-pause";
import { Clock, Config, Effect, Schema } from "effect";
import { changeSourcePauseAuthority } from "./source-pause-handoff.ts";
import { readSourcePauseState, SourcePauseUnavailable } from "./source-pause.ts";

const Commands = Schema.Union([
  Schema.Tuple([Schema.Literal("inspect")]),
  Schema.Tuple([Schema.Literal("take-over"), Schema.NumberFromString]),
  Schema.Tuple([Schema.Literal("restore-incumbent"), Schema.NonEmptyString]),
  Schema.Tuple([Schema.Literals(["pause", "resume"]), IngestionSource]),
]);

const operate = Effect.gen(function* () {
  const [action, input] = yield* Schema.decodeUnknownEffect(Commands)(process.argv.slice(2));
  const now = yield* Clock.currentTimeMillis;

  switch (action) {
    case "take-over": {
      const expectedCapture = yield* Schema.decodeUnknownEffect(
        SourcePauseCapture.fields.capturedAt,
      )(input);

      yield* changeSourcePauseAuthority(now, { kind: "take-over", expectedCapture });
      break;
    }

    case "restore-incumbent": {
      const raw = yield* Effect.tryPromise({
        try: () => Bun.file(input).text(),
        catch: () =>
          new SourcePauseUnavailable({
            message: "Could not read the incumbent source pause capture.",
          }),
      });

      const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(SourcePauseCapture))(
        raw,
        { onExcessProperty: "error" },
      );

      yield* changeSourcePauseAuthority(now, { kind: "restore-incumbent", capture });
      break;
    }

    case "pause":
    case "resume":
      yield* changeSourcePauseAuthority(now, {
        kind: "set",
        source: input,
        paused: action === "pause",
      });
      break;
    case "inspect":
      break;
  }

  const state = yield* readSourcePauseState(false);

  yield* Effect.logInfo("Source pause authority", state);
});

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");
    yield* operate.pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
  }),
);
