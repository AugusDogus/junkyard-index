import { strict as assert } from "node:assert";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createTulsaPairing } from "../src/migrations/tulsa-pairing.ts";

import { verifyTulsaAcquisition } from "./verify-tulsa-acquisition.ts";
import { verifyTulsaDays } from "./verify-tulsa-days.ts";

const verify = Effect.gen(function* () {
  yield* createTulsaPairing;
  const sql = yield* SqlClient.SqlClient;
  const day = "2026-11-15";
  yield* sql`INSERT INTO crawl_budget.tulsa_day(day,mode) VALUES(${day}::date,'paired')`;
  assert.ok(
    yield* Effect.isFailure(
      sql`UPDATE crawl_budget.tulsa_day SET mode='independent' WHERE day=${day}::date`,
    ),
  );
  const daily = yield* sql`SELECT mode FROM crawl_budget.tulsa_day WHERE day=${day}::date`;
  assert.deepEqual(daily, [{ mode: "paired" }]);
  assert.ok(
    yield* Effect.isFailure(
      sql`INSERT INTO crawl_budget.tulsa_slot(day,ordinal,url,ordinary_demand,worker_demand) VALUES (${day}::date,0,'https://chasencarsauto.com/inventory/',true,false)`,
    ),
  );
  yield* verifyTulsaDays;
  yield* verifyTulsaAcquisition;
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/)),
        ),
      ),
    );

    yield* verify.pipe(
      Effect.provide(
        PgClient.layer({
          path: socket + "/.s.PGSQL.5432",
          database: "postgres",
          maxConnections: 12,
          prepare: false,
        }),
      ),
      Effect.scoped,
    );
  }),
);
