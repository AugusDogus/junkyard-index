import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { ModelDetail } from "@junkyard-index/inventory/model-detail";
import { ModelRoutes } from "@junkyard-index/inventory/model-route";
import { Clock, Config, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { readSiteCatalog } from "../src/site-catalog.ts";

const modelInput = Schema.fromJsonString(
  Schema.Struct({
    capturedAt: Schema.Int,
    pages: Schema.Array(ModelDetail),
    routes: ModelRoutes,
  }),
);

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* TestClock.make();
  yield* clock.adjust(202);
  const read = readSiteCatalog.pipe(Effect.provideService(Clock.Clock, clock));
  yield* sql`INSERT INTO inventory.search_visibility VALUES(true,100,'[]','[{"source":"aero","publishedAt":99}]')`;
  yield* sql`INSERT INTO inventory.directory_sitemap(kind,entries,projection_sequence,captured_at,capture_sha256,chain_pages,region_pages)
    VALUES ('chains','[]',1,100,repeat('b',64),'[]',NULL),
      ('hubs','[]',1,100,repeat('b',64),NULL,'{"regions":[],"current":0,"latest":null,"stale":null}')`;
  const bootstrap = yield* read;
  assert.deepEqual(bootstrap.chains, []);
  assert.deepEqual(bootstrap.regions.regions, []);
  assert.equal(bootstrap.makes.pages[0].count, 1);
  assert.equal(
    (yield* Schema.decodeUnknownEffect(modelInput)(bootstrap.modelCatalog)).capturedAt,
    100,
  );

  yield* sql`INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
    SELECT 'h'||i,'aero',2005,'Honda','Civic','yard','Test','Wisconsin','WI',0,0,200,200 FROM generate_series(1,20) i`;
  yield* sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,committed_at,digest,accepted,observed)
    VALUES ('aero','yard','2026-12-01',201,202,repeat('b',64),21,21)`;
  const native = yield* read;
  assert.deepEqual(native.carSitemap.paths, ["/cars/honda", "/cars/honda/civic"]);
  assert.equal(native.board[0]?.count, 20);
  assert.equal(native.makes.routes.retired["/cars/old"], "/cars/honda");
  const catalog = yield* Schema.decodeUnknownEffect(modelInput)(native.modelCatalog);
  assert.deepEqual(JSON.parse(native.modelCatalog), catalog);
  const civic = catalog.pages.find((p) => p.make.slug === "honda");
  assert.equal(civic?.model.count, 20);
  assert.equal(civic?.yards[0]?.publishedAt, 202);
  assert.equal(civic?.yards[0]?.checkUnknown, false);
  assert.equal(civic?.yards[0]?.checkedAt, 202);
  assert.equal(catalog.routes.retired["/cars/ford/retired"], "/cars/ford/focus");
  yield* clock.adjust(36 * 3_600_000);
  assert.equal((yield* read).modelCatalog, native.modelCatalog);
  yield* clock.adjust(1);
  const stale = yield* read;
  assert.equal(stale.makes.pages[0].stale, "Last checked 1 day ago");
  assert.equal(
    (yield* Schema.decodeUnknownEffect(modelInput)(stale.modelCatalog)).capturedAt,
    202 + 36 * 3_600_000 + 1,
  );

  // Stale legacy yard_page_context checks do not downgrade a fresher crawl_publication,
  // while a newer context check timestamp is still preserved.
  yield* sql`UPDATE inventory.yard_page_context SET context=jsonb_set(context,'{yard,check}','{"at":98}')`;

  const fresh = yield* Schema.decodeUnknownEffect(modelInput)((yield* read).modelCatalog);

  assert.ok(fresh.pages.every((p) => p.yards[0]?.checkedAt === 202 && !p.yards[0]?.checkUnknown));

  yield* sql`UPDATE inventory.yard_page_context SET context=jsonb_set(context,'{yard,check}','{"at":250}')`;

  const retained = yield* Schema.decodeUnknownEffect(modelInput)((yield* read).modelCatalog);

  assert.ok(
    retained.pages.every((p) => p.yards[0]?.checkedAt === 250 && !p.yards[0]?.checkUnknown),
  );

  yield* sql`UPDATE inventory.yard SET operator='Test Group' WHERE source='aero' AND code='yard'`;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,operator,updated_at)
    VALUES ('aero','east','East','Madison','WI','Test Group',202)`;
  yield* sql`UPDATE inventory.vehicle SET location_code='east',observed_arrival_at=201
    WHERE vin IN ('h1','h2')`;
  yield* sql`UPDATE inventory.vehicle SET available_date='invalid' WHERE vin='h1'`;
  const directory = yield* read;
  const chain = directory.chains.find((row) => row.slug === "test-group");
  const state = directory.regions.regions.find((row) => row.slug === "wisconsin");
  assert.deepEqual(
    chain?.yards.map((yard) => yard.count).toSorted((a, b) => a - b),
    [2, 19],
  );
  assert.equal(state?.weekly, 2);
  assert.deepEqual(directory.landing.chains, [
    { name: "Test Group", href: "/chains/test-group", yards: 2 },
  ]);
  assert.equal(
    directory.landing.regions.find((row) => row.href === "/junkyards/wisconsin")?.yards,
    2,
  );

  yield* clock.adjust(7 * 86_400_000);
  assert.equal((yield* read).regions.regions.find((row) => row.slug === "wisconsin")?.weekly, 0);
  yield* sql`UPDATE inventory.vehicle SET missing_since_at=203 WHERE location_code='east'`;
  assert.deepEqual((yield* read).chains, []);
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

    return yield* verify.pipe(
      Effect.scoped,
      Effect.provide(
        PgClient.layer({ host: socket, database: "postgres", maxConnections: 1, prepare: false }),
      ),
    );
  }),
);
