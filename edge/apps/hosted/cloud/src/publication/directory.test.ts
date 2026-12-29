import { afterAll, expect, test } from "bun:test";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { publish, snapshotDatabase } from "../yard-snapshots/fixtures.ts";
import type { DirectoryChange } from "./directory-inputs.ts";
import { readDirectoryDifferences, readSearchDifferences } from "./directory-check.ts";
import { publishYardDirectory } from "./directory.ts";
import { checkYardSearch } from "./reconcile-yard.ts";

const { run, dispose } = snapshotDatabase();

afterAll(dispose);

const car = (n: number) => ({ vin: `1FTFW1ET0000000${10 + n}` });

const save = Effect.fnUntraced(function* (
  crawled: readonly string[],
  options: {
    readonly recount?: DirectoryChange["recount"];
    readonly alsoTouched?: DirectoryChange["affected"];
    readonly committedAt?: number;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const yards = crawled.map((code) => ({ source: "pyp" as const, code }));
  yield* TestClock.adjust("1 minute");

  const change = {
    source: "pyp" as const,
    affected: [...yards, ...(options.alsoTouched ?? [])],
    accepted: new Set(yards.map(YardPath.key)),
    arrivals: new Map<string, number>(),
    committedAt: options.committedAt ?? (yield* Clock.currentTimeMillis),
  };

  yield* sql.withTransaction(
    publishYardDirectory(options.recount ? { ...change, recount: options.recount } : change),
  );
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
        const repair = yield* save(["1"], { recount: "every-yard" }).pipe(Effect.flip);
        expect(String(repair)).toContain("pyp:2");
        yield* save(["1", "2"], { recount: "every-yard" });
        expect(yield* counts).toEqual([
          { code: "1", count: 1 },
          { code: "2", count: 1 },
        ]);
      }),
    ),
  30_000,
);

const Path = Schema.Struct({ path: Schema.String });

const ownerYard = { source: "yard_os", code: "owner" };

/** Yard OS moves a crawled car to its owner's yard. */
const takeOver = Effect.fnUntraced(function* (vin: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at)
    VALUES (${ownerYard.source}, ${ownerYard.code}, 'Owner yard', 'Laurel', 'MD', 1)
    ON CONFLICT DO NOTHING`;
  yield* sql`UPDATE inventory.vehicle SET (source, location_code) = (${ownerYard.source}, ${ownerYard.code})
    WHERE vin = ${vin}`;
});

test(
  "a crawl that takes a car back from an owner's yard gives that yard no directory entry or page",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1), car(2), car(3)]);
        yield* takeOver(car(2).vin);
        yield* takeOver(car(3).vin);
        yield* sql`UPDATE inventory.vehicle SET (source, location_code) = ('pyp', '1')
          WHERE vin = ${car(2).vin}`;
        yield* save(["1"], { alsoTouched: [ownerYard] });
        expect(yield* counts).toEqual([{ code: "1", count: 2 }]);
        expect(yield* sql`SELECT source, code FROM inventory.native_yard_context`).toEqual([
          { source: "pyp", code: "1" },
        ]);
      }),
    ),
  30_000,
);

test(
  "a repair leaves an owner's yard out",
  () =>
    run(
      Effect.gen(function* () {
        yield* publish("1", "Elkridge", [car(1), car(2)]);
        yield* takeOver(car(2).vin);
        yield* save(["1"], { recount: "every-yard" });
        expect(yield* counts).toEqual([{ code: "1", count: 1 }]);
      }),
    ),
  30_000,
);

test(
  "the daily check names the yards whose directory count is wrong",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1)]);
        yield* publish("2", "Laurel", [car(2), car(3)]);
        yield* publish("3", "Bowie", [car(4)]);
        expect(yield* readDirectoryDifferences).toEqual([]);

        // An owner's yard is not in the directory, but the yard it took the car from is.
        yield* takeOver(car(3).vin);
        // Another yard loses its only car.
        yield* sql`UPDATE inventory.vehicle SET missing_since_at = 1 WHERE vin = ${car(4).vin}`;

        const [laurel, bowie] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Path, Path]))(
          yield* sql`SELECT path FROM inventory.native_yard_context WHERE code IN ('2', '3') ORDER BY code`,
        );

        expect(yield* readDirectoryDifferences).toEqual([bowie.path, laurel.path]);

        // The save of another yard still goes through, and their own saves put them right.
        yield* save(["1"]);
        yield* save(["2", "3"]);
        expect(yield* readDirectoryDifferences).toEqual([]);

        // A yard the directory never listed has no path.
        yield* sql`UPDATE inventory.native_yard_directory SET inputs = (
          SELECT jsonb_agg(i) FROM jsonb_array_elements(inputs) i WHERE i->>'code' <> '1')`;
        yield* sql`DELETE FROM inventory.native_yard_context WHERE code = '1'`;
        expect(yield* readDirectoryDifferences).toEqual(["directory"]);
      }),
    ),
  30_000,
);

test(
  "a car the crawl stopped finding is not counted, and a yard with no other car has departed",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const departed = sql`SELECT i.code FROM inventory.native_yard_directory,
          jsonb_to_recordset(inputs) i(code text, "departedAt" float8) WHERE "departedAt" IS NOT NULL`;

        for (const options of [{}, { recount: "every-yard" as const }]) {
          yield* publish("1", "Elkridge", [car(1), car(2)]);
          yield* publish("2", "Laurel", [car(3)]);
          yield* sql`UPDATE inventory.vehicle SET missing_since_at = 1
            WHERE vin IN (${car(2).vin}, ${car(3).vin})`;
          yield* save(["1", "2"], options);
          expect(yield* counts).toEqual([
            { code: "1", count: 1 },
            { code: "2", count: 0 },
          ]);
          expect(yield* departed).toEqual([{ code: "2" }]);
        }
      }),
    ),
  30_000,
);

test(
  "each save moves the directory's commit time on, and an older one is refused",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1)]);
        const directory = sql`SELECT committed_at::float8 AS at, inputs FROM inventory.native_yard_directory`;
        yield* save(["1"]);
        const saved = yield* directory;
        const now = yield* Clock.currentTimeMillis;
        expect(saved).toMatchObject([{ at: now }]);

        yield* sql`DELETE FROM inventory.vehicle WHERE vin = ${car(1).vin}`;
        const older = yield* save(["1"], { committedAt: now - 1 }).pipe(Effect.flip);
        expect(String(older)).toContain("newer than the census commit");
        expect(yield* directory).toEqual(saved);
      }),
    ),
  30_000,
);

test(
  "a save is refused when search has a different number of cars than a yard it touched",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1), car(2)]);
        yield* publish("2", "Laurel", [car(3)]);
        const yards = ["1", "2"].map((code) => ({ source: "pyp", code }));
        yield* checkYardSearch(yards);
        yield* sql`UPDATE search.yard_point SET vehicles = vehicles - 1 WHERE location_code = '1'`;
        expect(String(yield* checkYardSearch(yards).pipe(Effect.flip))).toContain("disagree");
        yield* checkYardSearch(yards.slice(1));
        yield* sql`DELETE FROM search.yard_point WHERE location_code = '2'`;
        expect(String(yield* checkYardSearch(yards.slice(1)).pipe(Effect.flip))).toContain(
          "disagree",
        );
      }),
    ),
  30_000,
);

test(
  "the daily check names the yards whose cars in search are not the inventory's",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const elkridge = yield* publish("1", "Elkridge", [car(1), car(2)]);
        const laurel = yield* publish("2", "Laurel", [car(3), car(4)]);
        yield* sql`UPDATE inventory.vehicle SET missing_since_at = 1 WHERE vin = ${car(4).vin}`;
        expect(yield* readSearchDifferences).toEqual([]);

        yield* sql`UPDATE search.yard_point SET vehicles = 1 WHERE location_code = '1'`;
        expect(yield* readSearchDifferences).toEqual([elkridge]);

        yield* sql`UPDATE search.yard_point SET vehicles = 2 WHERE location_code = '1'`;
        yield* sql`DELETE FROM search.yard_point WHERE location_code = '2'`;
        expect(yield* readSearchDifferences).toEqual([laurel]);

        // A yard without a page has no path.
        yield* sql`DELETE FROM inventory.native_yard_context WHERE code = '2'`;
        expect(yield* readSearchDifferences).toEqual(["search"]);
      }),
    ),
  30_000,
);
