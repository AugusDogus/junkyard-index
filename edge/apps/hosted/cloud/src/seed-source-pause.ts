import { PgClient } from "@effect/sql-pg";
import { SourcePauseCapture } from "@junkyard-index/inventory/source-pause";
import { Clock, Config, Effect, Schema } from "effect";
import { SourcePauseUnavailable, storeSourcePause } from "./source-pause.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [path] = process.argv.slice(2);

    if (!path)
      return yield* new SourcePauseUnavailable({
        message: "Pass the private source pause capture filename.",
      });

    const raw = yield* Effect.tryPromise({
      try: () => Bun.file(path).text(),
      catch: () =>
        new SourcePauseUnavailable({ message: "Could not read the private source pause capture." }),
    });

    const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(SourcePauseCapture))(
      raw,
      { onExcessProperty: "error" },
    );

    const now = yield* Clock.currentTimeMillis;
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const outcome = yield* storeSourcePause(now, capture).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Read source pause capture", {
      capturedAt: capture.capturedAt,
      outcome,
    });
  }),
);
