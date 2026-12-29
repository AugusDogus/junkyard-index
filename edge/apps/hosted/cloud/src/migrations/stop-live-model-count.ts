import { Effect, Predicate, Schedule } from "effect";
import { SqlClient } from "effect/sql";

// Nothing reads inventory.live_model_count since saves count only the yards they touched (#1374).
// Its triggers still ran for every write to inventory.vehicle. The table stays, and goes stale,
// until it is dropped. A save from before #1374 can then commit a wrong yard count.
//
// Rolling back, in the orders that were tested:
//   Back to #1376, #1377 or #1378: roll back the code, no undo.
//   Back to #1374: roll back the code, then run undo 77 straight away.
//   Back to before #1374: run undo 76, roll back the code, then run undo 77.
export const stopLiveModelCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const dropTriggers = sql.withTransaction(
    Effect.gen(function* () {
      // Dropping a trigger waits for every open read of the table, and holds up new ones.
      yield* sql`SET LOCAL lock_timeout = '500ms'`;
      yield* sql`DROP TRIGGER IF EXISTS live_models_inserted ON inventory.vehicle`;
      yield* sql`DROP TRIGGER IF EXISTS live_models_updated ON inventory.vehicle`;
      yield* sql`DROP TRIGGER IF EXISTS live_models_deleted ON inventory.vehicle`;
      yield* sql`DROP TRIGGER IF EXISTS live_models_truncated ON inventory.vehicle`;
    }),
  );

  // A crawl save can use the table for minutes. Reads go on as usual between tries, and other
  // migrations in the same run are kept, because only this step's savepoint is rolled back.
  yield* dropTriggers.pipe(
    Effect.tapError(() =>
      Effect.logInfo("The old triggers on inventory.vehicle could not be dropped"),
    ),
    Effect.retry({
      while: (error) => Predicate.isTagged(error.reason, "LockTimeoutError"),
      schedule: Schedule.spaced("5 seconds"),
      times: 60,
    }),
  );
});
