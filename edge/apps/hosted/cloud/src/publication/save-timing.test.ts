import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { Effect, Exit, Logger } from "effect";
import { SqlClient } from "effect/sql";
import { summarize, withSaveTiming } from "./save-timing.ts";

const query = (statement: string, startedAt: number, endedAt: number) => ({
  statement,
  startedAt,
  endedAt,
});

test("adds up queries, the gaps between them and the wait for the lock", () => {
  expect(
    summarize(
      [
        query("LOCK", 0, 40),
        query("SELECT inventory.yard", 50, 60),
        query("INSERT search.vehicle", 70, 170),
        // Two at once count once.
        query("SELECT inventory.yard", 100, 180),
      ],
      200,
    ),
  ).toEqual({
    totalMs: 200,
    lockWaitMs: 40,
    queries: 4,
    queryMs: 160,
    betweenMs: 40,
    quickMs: 10,
    medianMs: 40,
    slowest: ["INSERT search.vehicle x1 100ms", "SELECT inventory.yard x2 90ms", "LOCK x1 40ms"],
  });
  expect(summarize([], 5)).toMatchObject({ queries: 0, betweenMs: 5, medianMs: 0 });
});

test("a save returns, commits and fails as it would without the log, which names no value", async () => {
  const logged: unknown[] = [];

  const watch = Logger.make(({ message }) => {
    logged.push(message);
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE SCHEMA inventory`;
      yield* sql`CREATE TABLE inventory.vehicle (vin text PRIMARY KEY)`;

      const save = (vin: string) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SELECT pg_advisory_xact_lock(1)`;
            yield* sql`LOCK TABLE inventory.vehicle IN SHARE ROW EXCLUSIVE MODE`;
            yield* sql`INSERT INTO inventory.vehicle ${sql.insert({ vin })}`;

            return yield* sql`WITH seen AS (SELECT vin FROM inventory.vehicle) SELECT count(*)::int AS n FROM seen`;
          }),
        );

      expect(yield* withSaveTiming("pyp", save("SECRETVIN1"))).toEqual([{ n: 1 }]);
      const failed = yield* withSaveTiming("pyp", save("SECRETVIN1")).pipe(Effect.exit);
      expect(Exit.isFailure(failed)).toBe(true);
      expect(yield* sql`SELECT vin FROM inventory.vehicle`).toEqual([{ vin: "SECRETVIN1" }]);
    }).pipe(Effect.provide(PgliteClient.layer()), Effect.provide(Logger.layer([watch]))),
  );

  const [saved, refused] = logged;
  expect(saved).toMatchObject([
    "Crawl save timing",
    { source: "pyp", outcome: "saved", colo: null, queries: 6 },
  ]);
  expect(refused).toMatchObject(["Crawl save timing", { outcome: "not saved" }]);
  expect(JSON.stringify(logged)).toContain("INSERT inventory.vehicle x1");
  expect(JSON.stringify(logged)).toContain("LOCK x2");
  expect(JSON.stringify(logged)).not.toContain("SECRET");
}, 30_000);
