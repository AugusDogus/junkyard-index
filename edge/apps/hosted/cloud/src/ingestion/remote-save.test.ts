import { PgliteClient } from "@effect/sql-pglite";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import {
  HttpClientRequest,
  HttpClientResponse,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { SqlClient } from "effect/sql";
import { isSqlError, SqlError, UnknownError } from "effect/sql/SqlError";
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
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { saveBesideDatabase, saveResponse } from "./remote-save.ts";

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

/** The save Worker, reached as over a service binding: only text crosses. */
const worker = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
  const web = yield* HttpClientRequest.toWeb(request);

  const response = yield* saveResponse.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)),
  );

  return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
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

/** Provides the test's database to a sender, which has no requirements of its own. */
const withDatabase = Effect.fnUntraced(function* (
  send: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, unknown, SqlClient.SqlClient>,
) {
  const sql = yield* SqlClient.SqlClient;

  return saveBesideDatabase((request) =>
    send(request).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
  );
});

test("the save Worker saves, repeats a receipt, and passes a refusal on word for word", async () => {
  await run(
    Effect.gen(function* () {
      const save = yield* withDatabase(worker);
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

test("a lost answer is saved once, whether or not the other save had finished", async () => {
  await run(
    Effect.gen(function* () {
      const identity = yield* stage("2026-12-24", ["a", "b"]);
      const sql = yield* SqlClient.SqlClient;

      const lost = yield* withDatabase((request) =>
        worker(request).pipe(Effect.andThen(Effect.fail("connection lost"))),
      );

      const receipt = yield* lost(identity);
      expect(receipt).toMatchObject({ accepted: 200 });
      expect(
        yield* sql`SELECT count(*)::int AS n FROM inventory.source_census WHERE receipt IS NOT NULL`,
      ).toEqual([{ n: 1 }]);

      const next = yield* stage("2026-12-25", ["a", "b"]);

      for (const answer of ["", "<html>", '{"outcome":"saved"}', '{"outcome":"other"}']) {
        const odd = yield* withDatabase((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(answer))),
        );

        expect(yield* odd(next)).toMatchObject({ runId: next.runId, accepted: 200 });
      }
    }),
  );
}, 30_000);

test("a lock that stays taken and database trouble come back as what the crawler retries", async () => {
  await run(
    Effect.gen(function* () {
      const identity = yield* stage("2026-12-24", ["a", "b"]);
      const answers = { lock_timeout: true, database_error: false } as const;

      for (const [outcome, isLock] of Object.entries(answers)) {
        const save = yield* withDatabase((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ outcome, message: "SqlError: from there" }),
            ),
          ),
        );

        const error = yield* save(identity).pipe(Effect.flip);

        if (!isSqlError(error)) throw new Error("Expected a database error");
        expect(isLockTimeoutError(error)).toBe(isLock);
        expect(String(error)).toContain("from there");
      }

      expect(yield* liveCars).toBe(0);
      expect(
        isLockTimeoutError(
          new SqlError({ reason: new UnknownError({ cause: { code: "55P03" } }) }),
        ),
      ).toBe(true);
    }),
  );
}, 30_000);

test("a crawler that is told to stop does not start a save of its own", async () => {
  await run(
    Effect.gen(function* () {
      const identity = yield* stage("2026-12-24", ["a", "b"]);
      const save = yield* withDatabase(() => Effect.never);
      const running = yield* Effect.forkChild(save(identity));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(running);
      expect(Exit.isFailure(yield* Fiber.await(running))).toBe(true);
      expect(yield* liveCars).toBe(0);
    }),
  );
}, 30_000);
