import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import { createInventory } from "./inventory.ts";
import { createLiveModelCount } from "./live-model-count.ts";

test("live model counts match a full recount after every kind of write", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;

      yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
        VALUES ('pyp','a','A','Dayton','OH',1),('pyp','b','B','Dayton','OH',1),('row52','c','C','Dayton','OH',1)`;

      const cars = (from: number, to: number) => sql`INSERT INTO inventory.vehicle
        (vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at,missing_since_at)
        SELECT 'VIN' || n,'pyp',2000,CASE n % 2 WHEN 0 THEN 'Ford' ELSE 'Honda' END,'M' || n % 3,
          CASE n % 4 WHEN 0 THEN 'b' ELSE 'a' END,'Yard','Ohio','OH',1,1,1,1,CASE n % 5 WHEN 0 THEN 5 END
        FROM generate_series(${from}::int,${to}::int) n
        ON CONFLICT (vin) DO UPDATE SET make='Kia',missing_since_at=NULL`;

      yield* cars(1, 40);
      yield* createLiveModelCount;

      const drift = sql`SELECT * FROM (
          SELECT source,location_code,make,model,count(*)::int AS vehicles FROM inventory.vehicle
            WHERE missing_since_at IS NULL GROUP BY 1,2,3,4
        ) live FULL JOIN (SELECT * FROM inventory.live_model_count WHERE vehicles <> 0) counted
          USING (source,location_code,make,model)
        WHERE live.vehicles IS DISTINCT FROM counted.vehicles`;

      expect(yield* drift).toEqual([]);

      const writes: readonly Statement.Statement<object>[] = [
        cars(35, 60),
        sql`UPDATE inventory.vehicle SET last_seen_at = 9`,
        sql`UPDATE inventory.vehicle SET missing_since_at = 9 WHERE model = 'M1'`,
        sql`UPDATE inventory.vehicle SET missing_since_at = NULL`,
        sql`UPDATE inventory.vehicle SET source = 'row52', location_code = 'c' WHERE make = 'Ford'`,
        sql`DELETE FROM inventory.vehicle WHERE model = 'M2'`,
        sql`TRUNCATE inventory.vehicle CASCADE`,
        cars(1, 10),
      ];

      for (const write of writes) {
        yield* write;
        expect(yield* drift).toEqual([]);
      }
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
