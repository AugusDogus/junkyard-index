import { afterAll, expect, test } from "bun:test";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { publish, snapshotDatabase } from "../yard-snapshots/fixtures.ts";
import type { DirectoryChange } from "./directory-inputs.ts";
import { publishYardDirectory } from "./directory.ts";

const { run, dispose } = snapshotDatabase();

afterAll(dispose);

const car = (n: number) => ({ vin: `1FTFW1ET0000000${10 + n}` });

const save = Effect.fnUntraced(function* (
  affected: readonly string[],
  recount?: DirectoryChange["recount"],
) {
  const sql = yield* SqlClient.SqlClient;
  const yards = affected.map((code) => ({ source: "pyp" as const, code }));
  yield* TestClock.adjust("1 minute");

  const change = {
    source: "pyp" as const,
    affected: yards,
    accepted: new Set(yards.map(YardPath.key)),
    arrivals: new Map<string, number>(),
    committedAt: yield* Clock.currentTimeMillis,
  };

  yield* sql.withTransaction(publishYardDirectory(recount ? { ...change, recount } : change));
});

const counts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ code: Schema.String, count: Schema.Int })),
  )(
    yield* sql`SELECT code, count FROM inventory.native_yard_directory,
      jsonb_to_recordset(inputs) i(code text, count int) ORDER BY code`,
  );
});

test(
  "a save counts the yards it touched, and one that lost its last car is marked departed",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1), car(2)]);
        yield* publish("2", "Laurel", [car(3)]);
        // A crawl of yard 1 finds yard 2's only car, so the save touches both.
        yield* sql`UPDATE inventory.vehicle SET location_code = '1' WHERE location_code = '2'`;
        yield* save(["1", "2"]);
        expect(yield* counts).toEqual([
          { code: "1", count: 3 },
          { code: "2", count: 0 },
        ]);
        expect(
          yield* sql`SELECT count(*)::int AS n FROM inventory.native_yard_directory,
          jsonb_to_recordset(inputs) i(code text, "departedAt" float8)
          WHERE code = '2' AND "departedAt" IS NOT NULL`,
        ).toEqual([{ n: 1 }]);
      }),
    ),
  30_000,
);

test(
  "a car a yard owner adds outside a crawl does not stop every other yard's save",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1)]);
        yield* publish("2", "Laurel", [car(2), car(3)]);
        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at)
        VALUES ('yard_os', 'owner', 'Owner yard', 'Laurel', 'MD', 1)`;
        // Yard OS takes the car over from the crawled yard and leaves the directory alone.
        yield* sql`UPDATE inventory.vehicle SET (source, location_code) = ('yard_os', 'owner')
        WHERE vin = ${car(3).vin}`;
        yield* save(["1"]);
        expect(yield* counts).toEqual([
          { code: "1", count: 1 },
          { code: "2", count: 2 },
        ]);

        // The yard that lost the car is right again after its own next save.
        yield* save(["2"]);
        expect(yield* counts).toEqual([
          { code: "1", count: 1 },
          { code: "2", count: 1 },
        ]);
      }),
    ),
  30_000,
);

test(
  "a repair counts every yard, and refuses a directory that lacks one",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1)]);
        yield* publish("2", "Laurel", [car(2), car(3)]);
        yield* sql`DELETE FROM inventory.vehicle WHERE vin = ${car(3).vin}`;
        const repair = yield* save(["1"], "every-yard").pipe(Effect.flip);
        expect(String(repair)).toContain("pyp:2");
        yield* save(["1", "2"], "every-yard");
        expect(yield* counts).toEqual([
          { code: "1", count: 1 },
          { code: "2", count: 1 },
        ]);
      }),
    ),
  30_000,
);
