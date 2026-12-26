import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { Config, Effect, Result, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { tickInboxWindow } from "../src/alert-inbox/window.ts";
import { YardDocument } from "../src/infrastructure/yard-page-route.ts";
import {
  publishedRunForDay,
  recordAttemptPublished,
  recordAttemptStart,
  recordAttemptStop,
} from "../src/ingestion/day-store.ts";
import { STALE_IN_FLIGHT_TAKEOVER_MS } from "../src/ingestion/schedule.ts";
import { allowSameDayOperatorRepublish } from "../src/migrations/same-day-operator-republish.ts";
import type {
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "../src/publication/contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  previousSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../src/publication/source.ts";
import { readMakeRollups } from "../src/make-rollups.ts";
import { readSiteCarSitemap } from "../src/site-car-sitemap.ts";
import { readSiteYards } from "../src/site-yards.ts";
import { readYardPage } from "../src/yard-response.ts";
import { acceptedKilleenPublication } from "../src/yard/killeen-publication.ts";

const socket = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
)(process.env.TEST_PG_SOCKET);

const pgBin = Schema.decodeUnknownSync(Schema.NonEmptyString)(process.env.TEST_PG_BIN);
const pgUrl = `postgresql://${userInfo().username}@localhost/postgres?host=${socket}`;

const undoSqlPath = new URL(
  "../src/migrations/same-day-operator-republish.undo.sql",
  import.meta.url,
).pathname;

function runPsql(args: readonly string[]) {
  return execFileSync(
    join(pgBin, "psql"),
    ["-XqAt", "-v", "ON_ERROR_STOP=1", "-h", socket, "-d", "postgres", ...args],
    { encoding: "utf8" },
  ).trim();
}

function runMigrate() {
  execFileSync("bun", ["run", "migrate"], {
    env: { ...process.env, PG_MIGRATION_URL: pgUrl },
    stdio: "pipe",
  });
}

// 1. Fresh DB migration (1..72) and idempotency re-run against real PostgreSQL 17.8.
runMigrate();

runMigrate();

const DAY = "2026-08-11";
const T0 = Date.parse(`${DAY}T10:00:00.000Z`);
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const yard = (code = "main"): CensusYard => ({
  source: "speedys",
  code,
  name: "Main Yard",
  operator: "Speedys",
  address: "100 Main St",
  city: "Dayton",
  state: "OH",
  postalCode: "45402",
  lat: 39.75,
  lng: -84.19,
  websiteUrl: null,
  phone: null,
  email: null,
});

const vehicle = (
  vin: string,
  options?: {
    readonly make?: string;
    readonly model?: string;
    readonly availableDate?: string | null;
  },
): CensusVehicle => ({
  source: "speedys",
  year: 2016,
  make: options?.make ?? "Honda",
  model: options?.model ?? "Civic",
  vin,
  locationCode: "main",
  locationName: "Main Yard",
  locationCity: "Dayton",
  state: "Ohio",
  stateAbbr: "OH",
  lat: 39.75,
  lng: -84.19,
  color: "Blue",
  stockNumber: null,
  imageUrl: null,
  detailsUrl: null,
  partsUrl: null,
  pricesUrl: null,
  section: null,
  row: null,
  space: null,
  engine: null,
  trim: null,
  transmission: null,
  availableDate: options?.availableDate === undefined ? "2026-08-10" : options.availableDate,
});

function buildRun(params: {
  readonly day?: string;
  readonly runId: string;
  readonly startedAt: number;
  readonly priorAccepted: number;
  readonly vehicles: readonly CensusVehicle[];
  readonly closureSha256: string;
}) {
  const day = params.day ?? DAY;

  const part: CensusPart = {
    ordinal: 0,
    yards: [yard("main")],
    vehicles: [...params.vehicles],
    observed: params.vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
    raw: params.vehicles.length,
    processed: params.vehicles.length,
    rejected: 0,
  };

  const identity = {
    source: "speedys" as const,
    day,
    runId: params.runId,
    closureSha256: params.closureSha256,
  };

  const plan: CensusPlan = {
    ...identity,
    startedAt: params.startedAt,
    ordinaryClock: {
      commitStartedAt: params.startedAt + 1_000,
      publishedAt: params.startedAt + 2_000,
    },
    priorAccepted: params.priorAccepted,
    parts: [censusPartDigest(part)],
    yards: [{ code: "main", disposition: "accepted" }],
    expected: {
      raw: params.vehicles.length,
      processed: params.vehicles.length,
      rejected: 0,
      unique: params.vehicles.length,
    },
  };

  return { identity, plan, part };
}

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Verify Migration 72 recorded and constraints updated cleanly.
  assert.deepEqual(
    yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id = 72`,
    [{ migration_id: 72, name: "same_day_operator_republish" }],
  );
  assert.equal(
    runPsql(["-c", "SELECT to_regclass('inventory.one_source_publication_per_day') IS NULL"]),
    "t",
  );
  assert.equal(
    runPsql([
      "-c",
      `SELECT pg_get_constraintdef(oid) FROM pg_constraint
       WHERE conrelid = 'inventory.source_census_published_yard'::regclass AND contype = 'p'`,
    ]),
    "PRIMARY KEY (source, day, run_id, code)",
  );
  assert.equal(
    runPsql([
      "-c",
      `SELECT count(*) FROM pg_constraint
       WHERE conrelid = 'alerts.search_publication'::regclass
         AND conname = 'search_publication_source_yard_day_key'`,
    ]),
    "0",
  );

  // Seed directory, sitemap, visibility, bootstrap, and alerts generation.
  const baselineAt = T0 - DAY_MS;

  const initialInput = {
    source: "speedys" as const,
    code: "main",
    name: "Main Yard",
    city: "Dayton",
    state: "OH",
    lat: 39.75,
    lng: -84.19,
    inventoryUrl: null,
    count: 4,
    metadata: null,
    check: null,
    departedAt: null,
    publishedAt: baselineAt,
  };

  const [initialContext] = YardContext.contexts([initialInput], {
    capturedAt: baselineAt,
    publications: [{ source: "speedys", publishedAt: baselineAt }],
    ownerHidden: [],
  });

  assert(initialContext);
  const yardPath = initialContext.yard.path.href;

  yield* sql`INSERT INTO inventory.seed(singleton,sha256,yards,vehicles) VALUES(true,repeat('a',64),1,4)`;
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('a',64),12,0,0,0)`;
  yield* sql`INSERT INTO inventory.search_visibility VALUES(true,${baselineAt},'[]',${JSON.stringify([{ source: "speedys", publishedAt: baselineAt }])}::jsonb)`;
  yield* sql`INSERT INTO inventory.car_sitemap(singleton,paths,last_published_at,captured_at,projection_sequence,capture_sha256)
    VALUES(true,ARRAY['/cars/honda/civic'],${baselineAt},${baselineAt},1,repeat('a',64))`;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
    VALUES('speedys','main','Main Yard','Dayton','OH',${baselineAt})`;
  yield* sql`INSERT INTO inventory.yard_page_publication VALUES(true,repeat('a',64),repeat('b',64),${baselineAt},1,
    '[{"key":"HONDA","name":"Honda","slug":"honda","models":[{"key":"CIVIC","name":"Civic","slug":"civic"}]}]')`;
  yield* sql`INSERT INTO inventory.yard_page_context(path,source,code,context)
    VALUES(${yardPath},'speedys','main',${JSON.stringify(initialContext)}::jsonb)`;
  yield* sql`INSERT INTO inventory.directory_sitemap(kind,entries,projection_sequence,captured_at,capture_sha256)
    VALUES('makes','[]',1,${baselineAt},repeat('b',64))`;
  yield* sql`INSERT INTO inventory.native_yard_directory(singleton,inputs)
    VALUES(true,${JSON.stringify([initialInput])}::jsonb)`;
  yield* sql`INSERT INTO alerts.transfer_generation VALUES(true,'pg-gen','auth-gen','dep-digest',20,20,0,0)`;
  yield* sql`INSERT INTO auth."user"(id,name,email) VALUES('u1','Buyer','buyer@example.invalid')`;
  yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled,last_checked_at)
    VALUES('s1','u1','Toyota Watch','','{"makes":["Toyota"]}',true,false,to_timestamp(${baselineAt}::float8/1000))`;

  yield* seedSourceCensusBaseline({
    source: "speedys",
    runId: "baseline-0",
    publishedAt: baselineAt,
    accepted: 4,
    sha256: "b".repeat(64),
    yards: [{ code: "main", accepted: 4 }],
  });

  const v1 = vehicle("1HGCM82633A000001");
  const v2 = vehicle("1HGCM82633A000002");
  const v3 = vehicle("1HGCM82633A000003");
  const v4 = vehicle("1HGCM82633A000004");

  const v5 = vehicle("1HGCM82633A000005", {
    make: "Toyota",
    model: "Camry",
    availableDate: DAY,
  });

  const v6 = vehicle("1HGCM82633A000006", {
    make: "Toyota",
    model: "Corolla",
    availableDate: DAY,
  });

  const v7 = vehicle("1HGCM82633A000007", {
    make: "Toyota",
    model: "RAV4",
    availableDate: DAY,
  });

  // Day 0 baseline run (4 Hondas live so yard arrival baseline is established).
  const day0 = buildRun({
    day: "2026-08-10",
    runId: "day0-r1",
    startedAt: T0 - 20 * HOUR_MS,
    priorAccepted: 4,
    vehicles: [v1, v2, v3, v4],
    closureSha256: "0".repeat(64),
  });

  yield* openSourceCensus(day0.plan);
  yield* stageSourceCensusPart(day0.identity, day0.part);
  yield* publishSourceCensus(day0.identity);

  // Publish Run 1 on DAY at 10:00Z: v4 goes missing, v5 arrives.
  const run1 = buildRun({
    runId: "day1-r1",
    startedAt: T0,
    priorAccepted: 4,
    vehicles: [v1, v2, v3, v5],
    closureSha256: "1".repeat(64),
  });

  yield* openSourceCensus(run1.plan);
  yield* stageSourceCensusPart(run1.identity, run1.part);
  const receipt1 = yield* publishSourceCensus(run1.identity);

  // Undo BEFORE two same-day runs exist succeeds cleanly and restores pre-72 schema!
  runPsql(["-f", undoSqlPath]);
  assert.equal(
    runPsql(["-c", "SELECT to_regclass('inventory.one_source_publication_per_day') IS NOT NULL"]),
    "t",
  );
  assert.equal(
    runPsql([
      "-c",
      `SELECT pg_get_constraintdef(oid) FROM pg_constraint
       WHERE conrelid = 'inventory.source_census_published_yard'::regclass AND contype = 'p'`,
    ]),
    "PRIMARY KEY (source, day, code)",
  );
  assert.equal(
    runPsql([
      "-c",
      `SELECT count(*) FROM pg_constraint
       WHERE conrelid = 'alerts.search_publication'::regclass
         AND conname = 'search_publication_source_yard_day_key'`,
    ]),
    "1",
  );

  // Re-apply Migration 72 via PgMigrator + direct idempotency call.
  yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 72`;
  runMigrate();
  yield* allowSameDayOperatorRepublish;

  // Test 3: Crash/retry run-level idempotency on Run 1.
  const seqBeforeReplay = runPsql(["-c", "SELECT alerts.current_publication_sequence()"]);
  const pubsBeforeReplay = runPsql(["-c", "SELECT count(*) FROM alerts.search_publication"]);
  const replay1 = yield* publishSourceCensus(run1.identity);
  assert.deepEqual(replay1, receipt1);
  assert.equal(runPsql(["-c", "SELECT alerts.current_publication_sequence()"]), seqBeforeReplay);
  assert.equal(runPsql(["-c", "SELECT count(*) FROM alerts.search_publication"]), pubsBeforeReplay);
  assert.deepEqual(
    yield* sql`SELECT missing_run_count FROM inventory.vehicle WHERE vin = '1HGCM82633A000004'`,
    [{ missing_run_count: 1 }],
  );

  // Test 2: Same-day count floor refusal (< 50% of run 1's 4 accepted -> 1 vehicle).
  const lowRun = buildRun({
    runId: "day1-low",
    startedAt: T0 + 30 * 60_000,
    priorAccepted: 4,
    vehicles: [v1],
    closureSha256: "9".repeat(64),
  });

  yield* openSourceCensus(lowRun.plan);
  yield* stageSourceCensusPart(lowRun.identity, lowRun.part);
  assert.ok(Result.isFailure(yield* Effect.result(publishSourceCensus(lowRun.identity))));
  assert.equal(runPsql(["-c", "SELECT alerts.current_publication_sequence()"]), seqBeforeReplay);

  // Test 1 + Test 7: Publish Run 2 one hour later on DAY (v4 still missing, v6 arrives).
  const run2 = buildRun({
    runId: "day1-r2",
    startedAt: T0 + HOUR_MS,
    priorAccepted: 4,
    vehicles: [v1, v2, v3, v5, v6],
    closureSha256: "2".repeat(64),
  });

  yield* openSourceCensus(run2.plan);
  yield* stageSourceCensusPart(run2.identity, run2.part);
  const receipt2 = yield* publishSourceCensus(run2.identity);
  assert.equal(receipt2.accepted, 5);
  assert.ok(receipt2.committedAt > receipt1.committedAt);

  // Verify 72h departure pin after Run 2: v4 stays pinned to Run 1's claim, NOT deleted, 1 departure row.
  const run1Claim = T0 + 1_000;
  assert.deepEqual(
    yield* sql`SELECT missing_since_at::text, missing_run_count FROM inventory.vehicle WHERE vin = '1HGCM82633A000004'`,
    [{ missing_since_at: String(run1Claim), missing_run_count: 2 }],
  );
  assert.deepEqual(
    yield* sql`SELECT count(*)::int AS n FROM inventory.vehicle_departure WHERE vin = '1HGCM82633A000004'`,
    [{ n: 1 }],
  );

  // Verify alerts sequence advanced monotonically on same-day republish UPDATE.
  assert.equal(
    Number(runPsql(["-c", "SELECT alerts.current_publication_sequence()"])),
    Number(seqBeforeReplay) + 1,
  );
  assert.equal(
    runPsql([
      "-c",
      `SELECT count(*) FROM alerts.search_publication WHERE source='speedys' AND yard='main' AND day='${DAY}'`,
    ]),
    "2",
  );

  // Verify cache/projection refresh (Condition 4 & Test 7):
  // - search.vehicle, search.facet_count, search.verify_default_count(), search.default_count_receipt
  // - inventory.native_yard_directory, inventory.native_yard_context
  // - readYardPage, readSiteYards, readSiteCarSitemap, previousSourceCensus, publishedRunForDay
  assert.deepEqual(
    yield* sql`SELECT count(*)::int AS n FROM search.vehicle WHERE source = 'speedys'`,
    [{ n: 6 }], // 5 live + 1 missing within 72h grace
  );
  assert.deepEqual(
    yield* sql`SELECT sum(vehicles)::int AS n FROM search.facet_count WHERE source = 'speedys'`,
    [{ n: 6 }],
  );
  assert.deepEqual(yield* sql`SELECT search.verify_default_count() AS ok`, [{ ok: true }]);

  const [dirRow] = yield* sql<{ committed_at: string }>`
    SELECT committed_at::text FROM inventory.native_yard_directory WHERE singleton`;

  assert.equal(Number(dirRow?.committed_at), receipt2.committedAt);

  const [ctxRow] = yield* sql<{ count: number; published_at: number }>`
    SELECT (context #>> '{yard,count}')::int AS count,
           (context #>> '{yard,publishedAt}')::float8 AS published_at
    FROM inventory.native_yard_context WHERE source = 'speedys' AND code = 'main'`;

  assert.deepEqual(ctxRow, { count: 5, published_at: T0 + HOUR_MS + 1_000 });

  const parsedRoute = YardDetailRoute.parse(yardPath);
  assert(parsedRoute);
  const yardHttp = HttpServerResponse.toWeb(yield* readYardPage(yardPath, parsedRoute));
  assert.equal(yardHttp.status, 200);

  const yardDoc = yield* Schema.decodeUnknownEffect(YardDocument)(
    yield* Effect.promise(() => yardHttp.json()),
  );

  assert.ok(yardDoc.html.includes("Camry"));
  assert.ok(yardDoc.html.includes("Corolla"));

  const siteYards = yield* readSiteYards([]);
  const speedysYard = siteYards.find((y) => y.source === "speedys" && y.code === "main");
  assert(speedysYard);
  assert.equal(speedysYard.count, 5);
  assert.equal(speedysYard.check?.at, receipt2.committedAt);

  const sitemap = yield* readSiteCarSitemap(new Set());
  assert.equal(sitemap.published, receipt2.committedAt);

  const rollups = yield* readMakeRollups;
  assert.ok(
    rollups.some(
      (r) => r[0] === "speedys" && r[1] === "main" && r[2] === "Toyota" && r[3] === "Corolla",
    ),
  );

  assert.equal((yield* previousSourceCensus("speedys")).runId, "day1-r2");
  assert.equal(yield* publishedRunForDay("speedys", DAY), "day1-r2");

  // Verify Undo SQL FAILS cleanly when two accepted runs exist on the same day!
  assert.throws(() => runPsql(["-f", undoSqlPath]));
  // Schema stayed untouched after failed undo rollback.
  assert.equal(
    runPsql(["-c", "SELECT to_regclass('inventory.one_source_publication_per_day') IS NULL"]),
    "t",
  );

  // Verify killeen-publication deterministic same-day selection when two vinplus runs exist.
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
    VALUES('vinplus','killeen','Killeen','Killeen','TX',${baselineAt})`;

  const vp1Plan = JSON.stringify({
    source: "vinplus",
    day: DAY,
    runId: "vp-1",
    closureSha256: "a".repeat(64),
    startedAt: T0,
    ordinaryClock: { commitStartedAt: T0 + 100, publishedAt: T0 + 200 },
  });

  const vp1Receipt = JSON.stringify({
    source: "vinplus",
    day: DAY,
    runId: "vp-1",
    closureSha256: "a".repeat(64),
    accepted: 10,
    observed: 10,
    yards: 1,
    committedAt: T0 + 300,
  });

  const vp2Plan = JSON.stringify({
    source: "vinplus",
    day: DAY,
    runId: "vp-2",
    closureSha256: "b".repeat(64),
    startedAt: T0 + 1000,
    ordinaryClock: { commitStartedAt: T0 + 1100, publishedAt: T0 + 1200 },
  });

  const vp2Receipt = JSON.stringify({
    source: "vinplus",
    day: DAY,
    runId: "vp-2",
    closureSha256: "b".repeat(64),
    accepted: 12,
    observed: 12,
    yards: 1,
    committedAt: T0 + 1300,
  });

  yield* sql`INSERT INTO inventory.source_census(source,day,run_id,closure_sha256,plan,receipt) VALUES
    ('vinplus',${DAY}::date,'vp-1',repeat('a',64),${vp1Plan}::jsonb,${vp1Receipt}::jsonb),
    ('vinplus',${DAY}::date,'vp-2',repeat('b',64),${vp2Plan}::jsonb,${vp2Receipt}::jsonb)`;
  yield* sql`INSERT INTO inventory.source_census_published_yard(source,day,run_id,code,disposition,accepted,observed) VALUES
    ('vinplus',${DAY}::date,'vp-1','killeen','accepted',10,10),
    ('vinplus',${DAY}::date,'vp-2','killeen','accepted',12,12)`;
  yield* sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
    VALUES('vinplus','killeen',${DAY}::date,${T0 + 1000},repeat('b',64),12,12,${T0 + 1300})`;

  const [killeen] = yield* sql<{ pub: { runId: string; yardCount: number } | null }>`
    SELECT ${acceptedKilleenPublication(sql)} AS pub
    FROM (VALUES ('vinplus', 'killeen')) AS c(source, code)`;

  assert.equal(killeen?.pub?.runId, "vp-2");
  assert.equal(killeen?.pub?.yardCount, 12);

  // Clean up synthetic vinplus rows so alerts test checks speedys cleanly.
  yield* sql`DELETE FROM alerts.search_publication WHERE source = 'vinplus'`;
  yield* sql`DELETE FROM inventory.crawl_publication WHERE source = 'vinplus'`;
  yield* sql`DELETE FROM inventory.source_census_published_yard WHERE source = 'vinplus'`;
  yield* sql`DELETE FROM inventory.source_census WHERE source = 'vinplus'`;
  yield* sql`UPDATE alerts.transfer_generation SET current_sequence = (SELECT max(sequence) FROM alerts.search_publication) WHERE singleton`;

  // Test 5: Alerts no duplicate emails (pre-18:00Z + post-18:40Z complete).
  yield* sql`UPDATE alerts.search_publication SET committed_at = ${T0 + 2_000} WHERE digest = ${"1".repeat(64)}`;
  yield* sql`UPDATE alerts.search_publication SET committed_at = ${T0 + HOUR_MS + 2_000} WHERE digest = ${"2".repeat(64)}`;

  const window1 = Date.parse(`${DAY}T18:05:00.000Z`);
  assert.deepEqual(yield* tickInboxWindow(window1), {
    status: "complete",
    searchesProcessed: 1,
    intentsCreated: 1,
    deferredSearches: 0,
  });

  // Run 3 after 18:40Z complete (19:00Z): restores v4 AND adds new Toyota v7.
  const run3At = Date.parse(`${DAY}T19:00:00.000Z`);

  const run3 = buildRun({
    runId: "day1-r3",
    startedAt: run3At,
    priorAccepted: 5,
    vehicles: [v1, v2, v3, v4, v5, v6, v7],
    closureSha256: "3".repeat(64),
  });

  yield* openSourceCensus(run3.plan);
  yield* stageSourceCensusPart(run3.identity, run3.part);
  yield* publishSourceCensus(run3.identity);
  yield* sql`UPDATE alerts.search_publication SET committed_at = ${run3At + 2_000} WHERE digest = ${"3".repeat(64)}`;

  // v4 restored cleanly on Run 3 and departure row withdrawn.
  assert.deepEqual(
    yield* sql`SELECT missing_since_at, missing_run_count FROM inventory.vehicle WHERE vin = '1HGCM82633A000004'`,
    [{ missing_since_at: null, missing_run_count: 0 }],
  );
  assert.deepEqual(
    yield* sql`SELECT count(*)::int AS n FROM inventory.vehicle_departure WHERE vin = '1HGCM82633A000004'`,
    [{ n: 0 }],
  );

  // No second alert email today after complete.
  assert.deepEqual(yield* tickInboxWindow(Date.parse(`${DAY}T19:05:00.000Z`)), {
    status: "complete",
    searchesProcessed: 0,
    intentsCreated: 0,
    deferredSearches: 0,
  });

  // Tomorrow picks up v7 once without repeating v5 or v6.
  assert.deepEqual(yield* tickInboxWindow(window1 + DAY_MS), {
    status: "complete",
    searchesProcessed: 1,
    intentsCreated: 1,
    deferredSearches: 0,
  });

  const intents = yield* sql<{ count: number; vins: string[] }>`
    SELECT (payload::jsonb->'match'->>'count')::int AS count,
           ARRAY(SELECT v->>'vin' FROM jsonb_array_elements(payload::jsonb->'match'->'previewVehicles') v ORDER BY 1) AS vins
    FROM alerts.inbox_intent ORDER BY publication_sequence`;

  assert.deepEqual(intents, [
    { count: 2, vins: ["1HGCM82633A000005", "1HGCM82633A000006"] },
    { count: 1, vins: ["1HGCM82633A000007"] },
  ]);

  // Test 4 & 6: Concurrent claim impossibility + failed republish preserves published=true.
  const firstClaim = yield* recordAttemptStart({
    source: "speedys",
    day: DAY,
    runId: "day1-r1",
    startedAt: T0,
  });

  assert(firstClaim);
  yield* recordAttemptPublished({
    source: "speedys",
    day: DAY,
    runId: "day1-r1",
    completedAt: T0 + 5_000,
  });

  assert.equal(
    yield* recordAttemptStart({
      source: "speedys",
      day: DAY,
      runId: "cron-blocked",
      startedAt: T0 + HOUR_MS,
      allowRepublish: false,
    }),
    null,
  );

  const repubClaim = yield* recordAttemptStart({
    source: "speedys",
    day: DAY,
    runId: "op-repub",
    startedAt: T0 + HOUR_MS,
    allowRepublish: true,
  });

  assert.equal(repubClaim?.attempts, 2);

  assert.equal(
    yield* recordAttemptStart({
      source: "speedys",
      day: DAY,
      runId: "op-repub-race",
      startedAt: T0 + HOUR_MS + 100,
      allowRepublish: true,
    }),
    null,
  );

  yield* recordAttemptStop({
    source: "speedys",
    day: DAY,
    runId: "op-repub",
    completedAt: T0 + HOUR_MS + 1_000,
    validationRejected: true,
    error: "Simulated republish rejection",
  });

  assert.deepEqual(
    yield* sql`SELECT published, validation_rejected FROM inventory.ingestion_source_day WHERE source = 'speedys' AND day = ${DAY}::date`,
    [{ published: true, validation_rejected: false }],
  );

  // Test 8: Stale in-flight takeover on real PostgreSQL 17.8 (dead republish on published=true
  //         cannot overlap before takeover window, never triggers cron, and yields exact 1 winner
  //         across two concurrent connections at takeover cutoff without incrementing failed_attempts).
  const deadStartAt = T0 + 2 * HOUR_MS;

  const deadRepub = yield* recordAttemptStart({
    source: "speedys",
    day: DAY,
    runId: "op-repub-dead",
    startedAt: deadStartAt,
    allowRepublish: true,
  });

  assert(deadRepub);

  assert.equal(
    yield* recordAttemptStart({
      source: "speedys",
      day: DAY,
      runId: "op-repub-early",
      startedAt: deadStartAt + STALE_IN_FLIGHT_TAKEOVER_MS - 1,
      allowRepublish: true,
    }),
    null,
  );

  assert.equal(
    yield* recordAttemptStart({
      source: "speedys",
      day: DAY,
      runId: "cron-must-not-take-over",
      startedAt: deadStartAt + STALE_IN_FLIGHT_TAKEOVER_MS + 60_000,
      allowRepublish: false,
    }),
    null,
  );

  const takeoverAt = deadStartAt + STALE_IN_FLIGHT_TAKEOVER_MS;

  const [pgRaceA, pgRaceB] = yield* Effect.all(
    [
      recordAttemptStart({
        source: "speedys",
        day: DAY,
        runId: "pg-takeover-a",
        startedAt: takeoverAt,
        allowRepublish: true,
      }),
      recordAttemptStart({
        source: "speedys",
        day: DAY,
        runId: "pg-takeover-b",
        startedAt: takeoverAt,
        allowRepublish: true,
      }),
    ],
    { concurrency: "unbounded" },
  );

  const pgWinners = [pgRaceA, pgRaceB].filter((r) => r !== null);
  assert.equal(pgWinners.length, 1);
  assert.equal(pgWinners[0]?.attempts, deadRepub.attempts + 1);
  assert.equal(pgWinners[0]?.failedAttempts, deadRepub.failedAttempts);

  // Verify safe undo AFTER pruning earlier same-day rows succeeds cleanly.
  yield* sql`DELETE FROM alerts.search_publication p
    WHERE EXISTS (
      SELECT 1 FROM alerts.search_publication newer
      WHERE (newer.source, newer.yard, newer.day) = (p.source, p.yard, p.day)
        AND newer.sequence > p.sequence
    )`;
  yield* sql`DELETE FROM inventory.source_census_published_yard y
    WHERE EXISTS (
      SELECT 1 FROM inventory.source_census c1
      JOIN inventory.source_census c2
        ON c2.source = c1.source AND c2.day = c1.day AND c2.receipt IS NOT NULL
      WHERE (c1.source, c1.day, c1.run_id) = (y.source, y.day, y.run_id)
        AND (c2.receipt->>'committedAt')::bigint > (c1.receipt->>'committedAt')::bigint
    )`;
  yield* sql`DELETE FROM inventory.source_census c1
    WHERE c1.receipt IS NOT NULL AND EXISTS (
      SELECT 1 FROM inventory.source_census c2
      WHERE c2.source = c1.source AND c2.day = c1.day AND c2.receipt IS NOT NULL
        AND (c2.receipt->>'committedAt')::bigint > (c1.receipt->>'committedAt')::bigint
    )`;

  runPsql(["-f", undoSqlPath]);
  assert.equal(
    runPsql(["-c", "SELECT to_regclass('inventory.one_source_publication_per_day') IS NOT NULL"]),
    "t",
  );

  // Re-apply Migration 72 as final state check.
  yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 72`;
  runMigrate();

  yield* Effect.logInfo(
    "Verified Migration 72 up/undo (before and after same-day runs), 72h departure pin, count floor, idempotency, concurrency locks, alerts, Killeen reader, and full cache/projection refresh against PostgreSQL 17.8.",
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const dir = yield* Config.String("TEST_PG_SOCKET");

    yield* verify.pipe(
      Effect.provide(
        PgClient.layer({
          path: join(dir, ".s.PGSQL.5432"),
          database: "postgres",
          maxConnections: 2,
          prepare: false,
        }),
      ),
    );
  }),
);
