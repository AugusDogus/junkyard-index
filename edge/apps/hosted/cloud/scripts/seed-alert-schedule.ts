import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { projectSearchRows } from "../src/search/publish.ts";

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lower = Date.parse("2025-11-30T18:30:00Z");
  yield* sql`CREATE SCHEMA auth_transfer`;
  yield* sql`CREATE TABLE auth_transfer.baseline(singleton boolean PRIMARY KEY, generation text NOT NULL)`;
  yield* sql`INSERT INTO auth_transfer.baseline VALUES(true,'fixture-auth')`;
  yield* sql`INSERT INTO auth."user"(id,name,email,discord_app_installed,discord_id) VALUES
    ('fixture-full','Synthetic','fixture-full@example.invalid',true,'fixture-full-discord'),
    ('fixture-lite','Synthetic','fixture-lite@example.invalid',true,'fixture-lite-discord')`;
  yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled,last_checked_at)
    VALUES ('full','fixture-full','Corolla arrivals','Corolla','{"makes":["Toyota"]}',true,true,to_timestamp(${lower}::float8/1000)),
      ('lite','fixture-lite','Lite Corolla arrivals','Corolla','{}',true,true,to_timestamp(${lower}::float8/1000)),
      ('baseline','fixture-full','Initialize only','Corolla','{}',true,true,NULL),
      ('empty','fixture-full','Unmatched','Accord','{}',true,true,to_timestamp(${lower}::float8/1000))`;
  yield* sql`INSERT INTO billing.polar_generation VALUES
    (true,'production','fixture-company',repeat('f',64),'2025-11-29','2025-11-30T17:00Z')`;
  yield* sql`INSERT INTO billing.operation_generation VALUES (true,'fixture-billing','fixture-auth',repeat('a',64))`;
  yield* sql`INSERT INTO billing.polar_admission_base VALUES
    (true,'legacy','production','fixture-company',repeat('f',64),repeat('a',64),'fixture-auth','fixture-billing',repeat('b',64))`;
  yield* sql`INSERT INTO billing.polar_customer(user_id,customer_id,tier) VALUES
    ('fixture-full','fixture-full-customer','full'),('fixture-lite','fixture-lite-customer','lite')`;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES
    ('pyp','fixture','Synthetic Yard','Dayton','Ohio',0),('row52','fixture','Hidden Yard','Dayton','Ohio',0)`;
  yield* sql`INSERT INTO inventory.seed(singleton,sha256,yards,vehicles) VALUES (true,repeat('a',64),2,8)`;
  yield* sql`INSERT INTO inventory.search_visibility VALUES
    (true,${lower},'["row52"]','[{"source":"pyp","publishedAt":null},{"source":"row52","publishedAt":null}]')`;
  yield* sql`INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,
    lat,lng,first_seen_at,last_seen_at,missing_run_count,first_sighting)
    SELECT '1TEST00000000000'||n,source,2005,make,model,'fixture',name,'Ohio','OH',0,0,
      ${lower}::bigint+offset_ms,${lower}::bigint+offset_ms,missing,kind
    FROM (VALUES
      ('01','pyp','Synthetic Yard','Toyota','Corolla',100000,0,'arrival'),
      ('02','pyp','Synthetic Yard','Toyota','Corolla',200000,0,'arrival'),
      ('03','pyp','Synthetic Yard','Toyota','Corolla',0,0,'arrival'),
      ('04','pyp','Synthetic Yard','Toyota','Corolla',300000,0,'yard_backfill'),
      ('05','pyp','Synthetic Yard','Toyota','Corolla',550000,0,'arrival'),
      ('06','pyp','Synthetic Yard','Honda','Civic',400000,0,'arrival'),
      ('07','pyp','Synthetic Yard','Toyota','Corolla',100000,1,'arrival'),
      ('08','row52','Hidden Yard','Toyota','Corolla',200000,0,'arrival')
    ) AS v(n,source,name,make,model,offset_ms,missing,kind)`;
  assert.equal(yield* projectSearchRows(sql`inventory.vehicle v`), 8);

  yield* sql`INSERT INTO alerts.transfer_generation VALUES(true,'fixture-alerts','fixture-auth','fixture',40,40,0,0)`;
  yield* sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
    VALUES('pyp','fixture','2025-11-30',0,repeat('c',64),7,7,${lower + 400_000})`;
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
        ),
      ),
    );

    yield* seed.pipe(
      Effect.provide(
        PgClient.layer({
          path: socket + "/.s.PGSQL.5432",
          database: "postgres",
          maxConnections: 1,
          prepare: false,
        }),
      ),
    );
  }),
);
