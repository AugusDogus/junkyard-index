import { afterAll, beforeAll, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, ManagedRuntime } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import { seedInventory } from "../test/search-inventory.ts";

const db = ManagedRuntime.make(PgliteClient.layer());

beforeAll(() => db.runPromise(seedInventory), 30_000);

afterAll(() => db.dispose());

const inRollback = <A, E>(name: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SAVEPOINT ${sql(name)}`;
        const result = yield* effect;
        yield* sql`ROLLBACK TO SAVEPOINT ${sql(name)}`;

        return result;
      }),
    );
  });

const drift = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`SELECT * FROM (
      SELECT source, location_code, service, (card #>> '{_geoloc,lat}')::float8 AS lat,
        (card #>> '{_geoloc,lng}')::float8 AS lng, count(*)::int AS vehicles
      FROM search.vehicle GROUP BY 1,2,3,4,5
    ) indexed FULL JOIN (SELECT * FROM search.yard_point WHERE vehicles > 0) points
      USING (source, location_code, service, lat, lng)
    WHERE indexed.vehicles IS DISTINCT FROM points.vehicles`;
});

test("yard points stay exact through every kind of vehicle write", async () => {
  await db.runPromise(
    inRollback(
      "point_writes",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        expect(yield* sql`SELECT FROM search.yard_point WHERE lat = 41.3`).toHaveLength(1);
        expect(yield* drift).toEqual([]);

        yield* sql`CREATE TEMP TABLE saved ON COMMIT DROP AS SELECT * FROM search.vehicle`;

        const writes: readonly Statement.Statement<object>[] = [
          sql`UPDATE search.vehicle SET card = jsonb_set(card, '{_geoloc,lat}', '35.5') WHERE year = 2016`,
          sql`UPDATE search.vehicle SET source = 'row52', location_code = 'moved' WHERE year = 2017`,
          sql`UPDATE search.vehicle SET service = 'both' WHERE year = 2018`,
          sql`UPDATE search.vehicle SET color = 'Blue'`,
          sql`UPDATE search.vehicle SET color = 'Red' WHERE false`,
          sql`DELETE FROM search.vehicle WHERE year = 2016`,
          sql`DELETE FROM search.vehicle`,
          sql`INSERT INTO search.vehicle SELECT * FROM saved`,
          sql`TRUNCATE search.vehicle`,
          sql`INSERT INTO search.vehicle SELECT * FROM saved WHERE year = 2017`,
        ];

        for (const write of writes) {
          yield* write;
          expect(yield* drift).toEqual([]);
        }
      }),
    ),
  );
});
