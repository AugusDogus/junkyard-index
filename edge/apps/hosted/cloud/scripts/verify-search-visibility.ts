import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Clock, Config, Effect, Schema } from "effect";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { readHiddenSources } from "../src/search-visibility.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [file] = process.argv.slice(2);

    if (!file) throw new Error("Pass the private anonymous grant path.");

    const expected = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Struct({
          hiddenSources: Schema.Array(IngestionSource),
        }),
      ),
    )(yield* Effect.promise(() => Bun.file(file).text()));

    const now = yield* Clock.currentTimeMillis;
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const actual = yield* readHiddenSources(now).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1 })),
    );

    assert.deepEqual(actual.toSorted(), expected.hiddenSources.toSorted());
    yield* Effect.logInfo("Guest visibility matches independent signed grant", {
      hidden: actual.length,
    });
  }),
);
