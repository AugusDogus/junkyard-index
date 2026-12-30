import { PgliteClient } from "@effect/sql-pglite";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import { HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { isSqlError } from "effect/sql/SqlError";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSearch } from "../migrations/search.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import type { CensusIdentity, CensusPart, CensusVehicle } from "../publication/contracts.ts";
import { isLockTimeoutError } from "../publication/lock-timeout.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  type SaveSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../publication/source.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import { reportMisplacedSave } from "./misplaced-save.ts";
import { inProcessSaveWorker } from "./remote-save.fixtures.ts";
import { checkSaveWorker, saveBesideDatabase } from "./remote-save.ts";

const setupSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createSearch;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* addPackedSearchCards;
  yield* createDefaultCountReceipt;
  yield* createYardPoints;
  yield* verifyFromYardPoints;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* createAcceptedCensusBaseline;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createNativeYardDirectory;
  yield* createVehicleObservation;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES(true, repeat('0', 64), 1, 0, 0, 0)`;
  yield* seedSourceCensusBaseline({
    source: "autorecycler",
    runId: "seed",
    publishedAt: Date.parse("2026-12-23T10:00:00Z"),
    accepted: 200,
    sha256: "a".repeat(64),
    yards: [
      { code: "a", accepted: 100 },
      { code: "b", accepted: 100 },
    ],
  });
});

const yard = (code: string) => ({
  source: "autorecycler" as const,
  code,
  name: `Yard ${code}`,
  operator: null,
  address: null,
  city: "Chicago",
  state: "IL",
  postalCode: null,
  lat: 41.88,
  lng: -87.63,
  websiteUrl: null,
  phone: null,
  email: null,
});

const cars = (code: string): CensusVehicle[] =>
  Array.from({ length: 100 }, (_, i) => ({
    source: "autorecycler",
    vin: `1AR${code.toUpperCase()}${String(i).padStart(13, "0")}`,
    year: 2018,
    make: "Honda",
    model: "Civic",
    color: null,
    stockNumber: null,
    imageUrl: null,
    availableDate: null,
    locationCode: code,
    locationName: `Yard ${code}`,
    locationCity: "Chicago",
    state: "Illinois",
    stateAbbr: "IL",
    lat: 41.88,
    lng: -87.63,
    section: null,
    row: null,
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  }));

/** Stages a finished crawl of both yards that found cars in `found`. */
const stage = Effect.fnUntraced(function* (day: string, found: readonly string[]) {
  const vehicles = found.flatMap(cars);

  const part: CensusPart = {
    ordinal: 0,
    yards: [yard("a"), yard("b")],
    vehicles,
    observed: vehicles.map(({ vin, locationCode }) => ({ vin, locationCode })),
    raw: vehicles.length,
    processed: vehicles.length,
    rejected: 0,
  };

  const startedAt = Date.parse(`${day}T10:00:00Z`);

  const identity: CensusIdentity = {
    source: "autorecycler",
    day,
    runId: `run-${day}`,
    closureSha256: day.replaceAll("-", "").padEnd(64, "c"),
  };

  yield* openSourceCensus({
    ...identity,
    startedAt,
    ordinaryClock: { commitStartedAt: startedAt + 1, publishedAt: startedAt + 2 },
    priorAccepted: 200,
    parts: [censusPartDigest(part)],
    yards: [
      { code: "a", disposition: "accepted" },
      { code: "b", disposition: "accepted" },
    ],
    expected: {
      raw: vehicles.length,
      processed: vehicles.length,
      rejected: 0,
      unique: vehicles.length,
    },
  });
  yield* stageSourceCensusPart(identity, part);

  return identity;
});

const run = (body: Effect.Effect<void, unknown, SqlClient.SqlClient>) =>
  Effect.runPromise(setupSchema.pipe(Effect.andThen(body), Effect.provide(PgliteClient.layer())));

const liveCars = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    n: number;
  }>`SELECT count(*)::int AS n FROM inventory.vehicle WHERE missing_since_at IS NULL`;

  return row?.n;
});

const silent = () => Effect.void;

/** Runs `body` in place of a real answer. */
const answering = (answer: string, status = 200) =>
  saveBesideDatabase(
    (request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(answer, { status }))),
    silent,
  );

/** Makes the next receipt fail with a database error code. */
const failReceipt = Effect.fnUntraced(function* (code: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE OR REPLACE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'no receipt' USING ERRCODE = '${code}'; END $$`);
  yield* sql`CREATE OR REPLACE TRIGGER refuse BEFORE UPDATE ON inventory.source_census
    FOR EACH ROW WHEN (NEW.receipt IS NOT NULL) EXECUTE FUNCTION public.refuse()`;
});

test("the save Worker saves, repeats a receipt, and passes a refusal on word for word", async () => {
  await run(
    Effect.gen(function* () {
      const save = saveBesideDatabase(yield* inProcessSaveWorker, silent);
      const first = yield* stage("2026-12-24", ["a", "b"]);
      const receipt = yield* save(first, { lockTimeoutMs: 1_000 });
      expect(receipt).toMatchObject({ ...first, accepted: 200, yards: 2 });
      expect(yield* liveCars).toBe(200);
      expect(yield* save(first)).toEqual(receipt);
      expect(yield* publishSourceCensus(first)).toEqual(receipt);

      const emptied = yield* stage("2026-12-25", ["a"]);
      const here = yield* publishSourceCensus(emptied).pipe(Effect.flip);
      const there = yield* save(emptied).pipe(Effect.flip);
      expect(isSqlError(there)).toBe(false);
      expect(String(there)).toBe(String(here));
      expect(yield* liveCars).toBe(200);
    }),
  );
}, 30_000);

test("a database error arrives as the same error, with the same text", async () => {
  await run(
    Effect.gen(function* () {
      const identity = yield* stage("2026-12-24", ["a", "b"]);
      const save = saveBesideDatabase(yield* inProcessSaveWorker, silent);

      const seen = (error: Effect.Error<ReturnType<SaveSourceCensus>>) => {
        if (!isSqlError(error)) throw new Error("Expected a database error");

        return {
          reason: error.reason._tag,
          again: error.isRetryable,
          lock: isLockTimeoutError(error),
          text: String(error),
        };
      };

      for (const [code, reason, again] of [
        ["40P01", "DeadlockError", true],
        ["40001", "SerializationError", true],
        ["57014", "StatementTimeoutError", true],
        ["55P03", "LockTimeoutError", true],
        ["23514", "ConstraintError", false],
        ["42601", "SqlSyntaxError", false],
        ["22012", "UnknownError", false],
      ] as const) {
        yield* failReceipt(code);
        const here = seen(yield* publishSourceCensus(identity).pipe(Effect.flip));
        expect(here).toMatchObject({ reason, again });
        expect(seen(yield* save(identity).pipe(Effect.flip))).toEqual(here);
      }

      expect(yield* liveCars).toBe(0);
    }),
  );
}, 30_000);

test("a lost answer is saved once, whether or not the other save had finished", async () => {
  await run(
    Effect.gen(function* () {
      const identity = yield* stage("2026-12-24", ["a", "b"]);
      const sql = yield* SqlClient.SqlClient;
      const worker = yield* inProcessSaveWorker;
      const reports: string[] = [];

      const lost = saveBesideDatabase(
        (request) => worker(request).pipe(Effect.andThen(Effect.fail("connection lost"))),
        (source, problem) => Effect.sync(() => void reports.push(`${source}: ${problem}`)),
      );

      const receipt = yield* lost(identity);
      expect(receipt).toMatchObject({ accepted: 200 });
      expect(reports).toEqual(["autorecycler: The save Worker gave no answer."]);
      expect(
        yield* sql`SELECT count(*)::int AS n FROM inventory.source_census WHERE receipt IS NOT NULL`,
      ).toEqual([{ n: 1 }]);

      const next = yield* stage("2026-12-25", ["a", "b"]);

      for (const answer of ["", "<html>", '{"outcome":"saved"}', '{"outcome":"other"}'])
        expect(yield* answering(answer)(next)).toMatchObject({ runId: next.runId, accepted: 200 });
    }),
  );
}, 30_000);

test("a save Worker that cannot reach the database leaves the save to the crawler", async () => {
  await run(
    Effect.gen(function* () {
      const identity = yield* stage("2026-12-24", ["a", "b"]);
      const sql = yield* SqlClient.SqlClient;
      const worker = yield* inProcessSaveWorker;
      yield* failReceipt("08006");

      const save = saveBesideDatabase(
        (request) =>
          worker(request).pipe(
            Effect.tap(({ status }) => Effect.sync(() => expect(status).toBe(500))),
            Effect.tap(sql`DROP TRIGGER refuse ON inventory.source_census`),
          ),
        silent,
      );

      expect(yield* save(identity)).toMatchObject({ accepted: 200 });
    }),
  );
}, 30_000);

test("a save far from the database is reported, and one beside it is not", async () => {
  await run(
    Effect.gen(function* () {
      const identity = yield* stage("2026-12-24", ["a", "b"]);
      const receipt = yield* publishSourceCensus(identity);
      const reports: string[] = [];

      for (const colo of ["IAD", null, "SIN"])
        yield* saveBesideDatabase(
          (request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ outcome: "saved", receipt, colo }),
              ),
            ),
          (_source, problem) => Effect.sync(() => void reports.push(problem)),
        )(identity);

      expect(reports).toEqual(["The save Worker ran in SIN, far from the database."]);
    }),
  );
}, 30_000);

test("the deploy check asks for a save no crawl made, and it writes nothing", async () => {
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = yield* inProcessSaveWorker;
      expect(yield* checkSaveWorker(worker, "2026-12-24")).toMatchObject({ ok: true, status: 200 });
      expect(yield* sql`SELECT count(*)::int AS n FROM inventory.source_census`).toEqual([
        { n: 0 },
      ]);
      expect(yield* checkSaveWorker(() => Effect.fail("unreachable"), "2026-12-24")).toMatchObject({
        ok: false,
        status: 503,
      });
    }),
  );
}, 30_000);

test("a crawler that is told to stop does not start a save of its own", async () => {
  await run(
    Effect.gen(function* () {
      const identity = yield* stage("2026-12-24", ["a", "b"]);
      const save = saveBesideDatabase(() => Effect.never, silent);
      const running = yield* Effect.forkChild(save(identity));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(running);
      expect(Exit.isFailure(yield* Fiber.await(running))).toBe(true);
      expect(yield* liveCars).toBe(0);
    }),
  );
}, 30_000);

test("an alert about misplaced saves goes out once a day, and again when it did not arrive", async () => {
  const objects = new Map<string, string>();

  const bucket: HandoffBucket = {
    get: () => Effect.succeed(null),
    put: (key, value) =>
      Effect.sync(() => {
        if (objects.has(key)) return null;
        objects.set(key, String(value));

        return {};
      }),
    delete: (key) => Effect.sync(() => void objects.delete(String(key))),
  };

  let arrives = false;
  const sent: string[] = [];

  const report = reportMisplacedSave(bucket, ({ key }) =>
    Effect.sync(() => {
      sent.push(key);

      return arrives;
    }),
  );

  await Effect.runPromise(report("pyp", "far"));
  arrives = true;
  await Effect.runPromise(report("pyp", "far"));
  await Effect.runPromise(report("row52", "far"));
  expect(sent).toHaveLength(2);
});
