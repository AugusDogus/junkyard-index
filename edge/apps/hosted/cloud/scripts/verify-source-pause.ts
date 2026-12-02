import { strict as assert } from "node:assert";
import { PgClient } from "@effect/sql-pg";
import { sourcePauseMaxAgeMs } from "@junkyard-index/inventory/source-pause";
import { Config, Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { readPausedSources, requireRunnableSource, storeSourcePause } from "../src/source-pause.ts";

const verify = Effect.gen(function* () {
  const now = 100_000_000;

  const initial = {
    capturedAt: now - 2,
    ownerPaused: ["alshned"],
    flagPaused: ["michigantruck"],
  } as const;

  const sql = yield* SqlClient.SqlClient;

  assert.ok(Result.isFailure(yield* Effect.result(requireRunnableSource("alshned", now))));

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* storeSourcePause(now, initial);
      yield* storeSourcePause(now, initial);
      assert.deepEqual(yield* readPausedSources(now), new Set(["alshned", "michigantruck"]));

      for (const source of ["alshned", "michigantruck", "upullitne"] as const)
        assert.ok(Result.isFailure(yield* Effect.result(requireRunnableSource(source, now))));

      yield* requireRunnableSource("pyp", now);

      const resume = { capturedAt: now - 1, ownerPaused: [], flagPaused: [] };

      yield* storeSourcePause(now, resume);
      yield* requireRunnableSource("alshned", now);
      assert.ok(Result.isFailure(yield* Effect.result(storeSourcePause(now, initial))));

      const conflict = { ...initial, capturedAt: resume.capturedAt };

      assert.ok(Result.isFailure(yield* Effect.result(storeSourcePause(now, conflict))));
      assert.ok(
        Result.isFailure(
          yield* Effect.result(
            requireRunnableSource("alshned", resume.capturedAt + sourcePauseMaxAgeMs),
          ),
        ),
      );

      yield* sql`DELETE FROM inventory.source_pause`;
    }),
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    yield* verify.pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
    yield* Effect.logInfo(
      "Verified paused, runnable, retired, expired, and conflicting source control evidence",
    );
  }),
);
