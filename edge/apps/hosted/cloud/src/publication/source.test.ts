import { createHash } from "node:crypto";
import { PgliteClient } from "@effect/sql-pglite";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import type {
  CensusIdentity,
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "./contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "./source.ts";

const makeYard = (code: string): CensusYard => ({
  source: "autorecycler",
  code,
  name: `Yard ${code}`,
  operator: `Yard ${code}`,
  address: "100 Main St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  lat: 41.88,
  lng: -87.63,
  websiteUrl: "https://example.invalid",
  phone: null,
  email: null,
});

const makeVehicle = (
  locationCode: string,
  prefix: string,
  index: number,
  availableDate: string,
): CensusVehicle => ({
  source: "autorecycler",
  vin: `${prefix}${String(index).padStart(17 - prefix.length, "0")}`,
  year: 2018,
  make: "Honda",
  model: "Civic",
  color: "Silver",
  stockNumber: `STK-${locationCode}-${index}`,
  imageUrl: null,
  availableDate,
  locationCode,
  locationName: `Yard ${locationCode}`,
  locationCity: "Chicago",
  state: "Illinois",
  stateAbbr: "IL",
  lat: 41.88,
  lng: -87.63,
  section: null,
  row: "A1",
  space: null,
  detailsUrl: null,
  partsUrl: null,
  pricesUrl: null,
  engine: null,
  trim: null,
  transmission: null,
});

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
});

function closureSha(source: string, day: string, runId: string, parts: readonly string[]) {
  return createHash("sha256").update(JSON.stringify({ source, day, runId, parts })).digest("hex");
}

test("publishSourceCensus rejects an accepted yard with 0 staged vehicles and 0 observations when it had prior cars, unless preserved or explicitly confirmed", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;

      const day1 = "2026-12-24";
      const day2 = "2026-12-25";
      const day3 = "2026-12-26";
      const day1Start = Date.parse(`${day1}T10:00:00Z`);
      const day2Start = Date.parse(`${day2}T10:00:00Z`);
      const day3Start = Date.parse(`${day3}T10:00:00Z`);
      const arrivalIso = `${day1}T08:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "autorecycler",
        runId: "seed-0",
        publishedAt: day1Start - 86_400_000,
        accepted: 200,
        sha256: "a".repeat(64),
        yards: [
          { code: "yard-a", accepted: 120 },
          { code: "yard-b", accepted: 80 },
        ],
      });

      // Publish Day 1 cleanly with 120 cars in yard-a and 80 cars in yard-b.
      const yardAVehicles = Array.from({ length: 120 }, (_, i) =>
        makeVehicle("yard-a", "1ARAA", i + 1, arrivalIso),
      );

      const yardBVehicles = Array.from({ length: 80 }, (_, i) =>
        makeVehicle("yard-b", "1ARBB", i + 1, arrivalIso),
      );

      const day1Part: CensusPart = {
        ordinal: 0,
        yards: [makeYard("yard-a"), makeYard("yard-b")],
        vehicles: [...yardAVehicles, ...yardBVehicles],
        observed: [...yardAVehicles, ...yardBVehicles].map((v) => ({
          vin: v.vin,
          locationCode: v.locationCode,
        })),
        raw: 200,
        processed: 200,
        rejected: 0,
      };

      const day1Digest = censusPartDigest(day1Part);

      const day1Id: CensusIdentity = {
        source: "autorecycler",
        day: day1,
        runId: "run-day1",
        closureSha256: closureSha("autorecycler", day1, "run-day1", [day1Digest]),
      };

      yield* openSourceCensus({
        ...day1Id,
        startedAt: day1Start,
        ordinaryClock: { commitStartedAt: day1Start + 1_000, publishedAt: day1Start + 2_000 },
        priorAccepted: 200,
        parts: [day1Digest],
        yards: [
          { code: "yard-a", disposition: "accepted" },
          { code: "yard-b", disposition: "accepted" },
        ],
        expected: { raw: 200, processed: 200, rejected: 0, unique: 200 },
      });
      yield* stageSourceCensusPart(day1Id, day1Part);
      yield* publishSourceCensus(day1Id);

      // Day 2 Attempt A (BUG REPRO): yard-b is marked disposition="accepted" with 0 vehicles and 0 observations
      // and NO confirmedDropYards. publishSourceCensus MUST fail with SourceCensusConflict and keep yard-b live!
      const badPart: CensusPart = {
        ordinal: 0,
        yards: [makeYard("yard-a"), makeYard("yard-b")],
        vehicles: yardAVehicles,
        observed: yardAVehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
        raw: 120,
        processed: 120,
        rejected: 0,
      };

      const badDigest = censusPartDigest(badPart);

      const badId: CensusIdentity = {
        source: "autorecycler",
        day: day2,
        runId: "run-day2-unconfirmed-empty",
        closureSha256: closureSha("autorecycler", day2, "run-day2-unconfirmed-empty", [badDigest]),
      };

      yield* openSourceCensus({
        ...badId,
        startedAt: day2Start,
        ordinaryClock: { commitStartedAt: day2Start + 1_000, publishedAt: day2Start + 2_000 },
        priorAccepted: 200,
        parts: [badDigest],
        yards: [
          { code: "yard-a", disposition: "accepted" },
          { code: "yard-b", disposition: "accepted" },
        ],
        expected: { raw: 120, processed: 120, rejected: 0, unique: 120 },
      });
      yield* stageSourceCensusPart(badId, badPart);
      const badResult = yield* publishSourceCensus(badId).pipe(Effect.result);
      expect(Result.isFailure(badResult)).toBe(true);

      if (Result.isFailure(badResult)) {
        expect(String(badResult.failure)).toContain("yard-b");
      }

      const [liveAfterConflict] = yield* sql<{ liveB: number }>`SELECT
        count(*)::integer AS "liveB"
        FROM inventory.vehicle
        WHERE source='autorecycler' AND location_code='yard-b' AND missing_since_at IS NULL`;

      expect(liveAfterConflict?.liveB).toBe(80);

      // Day 2 Attempt B: yard-b is properly marked disposition="preserved" -> succeeds and keeps all 80 live cars!
      const preservedPart: CensusPart = {
        ordinal: 0,
        yards: [makeYard("yard-a")],
        vehicles: yardAVehicles,
        observed: yardAVehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
        raw: 120,
        processed: 120,
        rejected: 0,
      };

      const preservedDigest = censusPartDigest(preservedPart);

      const preservedId: CensusIdentity = {
        source: "autorecycler",
        day: day2,
        runId: "run-day2-preserved",
        closureSha256: closureSha("autorecycler", day2, "run-day2-preserved", [preservedDigest]),
      };

      yield* openSourceCensus({
        ...preservedId,
        startedAt: day2Start + 60_000,
        ordinaryClock: { commitStartedAt: day2Start + 61_000, publishedAt: day2Start + 62_000 },
        priorAccepted: 200,
        parts: [preservedDigest],
        yards: [
          { code: "yard-a", disposition: "accepted" },
          { code: "yard-b", disposition: "preserved" },
        ],
        expected: { raw: 120, processed: 120, rejected: 0, unique: 120 },
      });
      yield* stageSourceCensusPart(preservedId, preservedPart);
      const preservedReceipt = yield* publishSourceCensus(preservedId);
      expect(preservedReceipt.accepted).toBe(120);
      expect(preservedReceipt.yards).toBe(1);

      const [liveAfterPreserved] = yield* sql<{ liveB: number }>`SELECT
        count(*)::integer AS "liveB"
        FROM inventory.vehicle
        WHERE source='autorecycler' AND location_code='yard-b' AND missing_since_at IS NULL`;

      expect(liveAfterPreserved?.liveB).toBe(80);

      // Day 3: yard-b is explicitly confirmed on a 2nd UTC day via confirmedDropYards -> accepted!
      const confirmedId: CensusIdentity = {
        source: "autorecycler",
        day: day3,
        runId: "run-day3-confirmed",
        closureSha256: closureSha("autorecycler", day3, "run-day3-confirmed", [badDigest]),
      };

      const confirmedPlan: CensusPlan = {
        ...confirmedId,
        startedAt: day3Start,
        ordinaryClock: { commitStartedAt: day3Start + 1_000, publishedAt: day3Start + 2_000 },
        priorAccepted: 120,
        parts: [badDigest],
        yards: [
          { code: "yard-a", disposition: "accepted" },
          { code: "yard-b", disposition: "accepted" },
        ],
        expected: { raw: 120, processed: 120, rejected: 0, unique: 120 },
        confirmedDropYards: ["yard-b"],
      };

      yield* openSourceCensus(confirmedPlan);
      yield* stageSourceCensusPart(confirmedId, badPart);
      const confirmedReceipt = yield* publishSourceCensus(confirmedId);
      expect(confirmedReceipt.accepted).toBe(120);
      expect(confirmedReceipt.yards).toBe(2);

      const [liveAfterConfirmed] = yield* sql<{ liveB: number }>`SELECT
        count(*)::integer AS "liveB"
        FROM inventory.vehicle
        WHERE source='autorecycler' AND location_code='yard-b' AND missing_since_at IS NULL`;

      expect(liveAfterConfirmed?.liveB).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("publishSourceCensus allows overlapping same-day per-tenant urgiis publishes without rejecting the second tenant", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      // Mirror the inventory portion of allowSameDayOperatorRepublish (production migration).
      yield* sql`DROP INDEX IF EXISTS inventory.one_source_publication_per_day`;
      yield* sql`ALTER TABLE inventory.source_census_published_yard
        DROP CONSTRAINT IF EXISTS source_census_published_yard_pkey,
        ADD PRIMARY KEY (source, day, run_id, code)`;

      const day = "2026-12-27";
      const tEagleStart = Date.parse(`${day}T04:00:00Z`);
      // Tenant 2 (fitz) started BEFORE tenant 1 (eagle-martinsburg) published.
      const tFitzStart = Date.parse(`${day}T04:01:00Z`);
      const tEaglePublished = Date.parse(`${day}T04:05:00Z`);
      const tFitzPublished = Date.parse(`${day}T04:06:00Z`);
      const arrivalIso = `${day}T03:00:00.000Z`;

      const makeUrgYard = (code: string): CensusYard => ({
        ...makeYard(code),
        source: "urgiis",
      });

      const makeUrgVehicle = (code: string, prefix: string, index: number): CensusVehicle => ({
        ...makeVehicle(code, prefix, index, arrivalIso),
        source: "urgiis",
      });

      yield* seedSourceCensusBaseline({
        source: "urgiis",
        runId: "urg-seed",
        publishedAt: tEagleStart - 86_400_000,
        accepted: 570,
        sha256: "b".repeat(64),
        yards: [
          { code: "dings", accepted: 380 },
          { code: "fitz", accepted: 190 },
        ],
      });

      const dingsCars = Array.from({ length: 380 }, (_, i) =>
        makeUrgVehicle("dings", "1UDNG", i + 1),
      );

      const fitzCars = Array.from({ length: 190 }, (_, i) =>
        makeUrgVehicle("fitz", "1UFIT", i + 1),
      );

      const dingsPart: CensusPart = {
        ordinal: 0,
        yards: [makeUrgYard("dings")],
        vehicles: dingsCars,
        observed: dingsCars.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
        raw: 380,
        processed: 380,
        rejected: 0,
      };

      const dingsDigest = censusPartDigest(dingsPart);

      const dingsId: CensusIdentity = {
        source: "urgiis",
        day,
        runId: "auto-urgiis_dings-1",
        closureSha256: closureSha("urgiis", day, "auto-urgiis_dings-1", [dingsDigest]),
      };

      yield* openSourceCensus({
        ...dingsId,
        startedAt: tEagleStart,
        ordinaryClock: { commitStartedAt: tEaglePublished - 1_000, publishedAt: tEaglePublished },
        priorAccepted: 0,
        parts: [dingsDigest],
        yards: [
          { code: "dings", disposition: "accepted" },
          { code: "fitz", disposition: "preserved" },
        ],
        expected: { raw: 380, processed: 380, rejected: 0, unique: 380 },
      });
      yield* stageSourceCensusPart(dingsId, dingsPart);
      const dingsReceipt = yield* publishSourceCensus(dingsId);
      expect(dingsReceipt.accepted).toBe(380);

      // Now publish fitz with startedAt < tEaglePublished (overlapping crawl!).
      const fitzPart: CensusPart = {
        ordinal: 0,
        yards: [makeUrgYard("fitz")],
        vehicles: fitzCars,
        observed: fitzCars.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
        raw: 190,
        processed: 190,
        rejected: 0,
      };

      const fitzDigest = censusPartDigest(fitzPart);

      const fitzId: CensusIdentity = {
        source: "urgiis",
        day,
        runId: "auto-urgiis_fitz-1",
        closureSha256: closureSha("urgiis", day, "auto-urgiis_fitz-1", [fitzDigest]),
      };

      yield* openSourceCensus({
        ...fitzId,
        startedAt: tFitzStart,
        ordinaryClock: { commitStartedAt: tFitzPublished - 1_000, publishedAt: tFitzPublished },
        priorAccepted: 0,
        parts: [fitzDigest],
        yards: [
          { code: "dings", disposition: "preserved" },
          { code: "fitz", disposition: "accepted" },
        ],
        expected: { raw: 190, processed: 190, rejected: 0, unique: 190 },
      });
      yield* stageSourceCensusPart(fitzId, fitzPart);
      const fitzReceipt = yield* publishSourceCensus(fitzId);
      expect(fitzReceipt.accepted).toBe(190);

      // Both yards are live and preserve independent crawl_publication timestamps.
      const rows = yield* sql<{ yard: string; accepted: number; committed_at: number }>`
        SELECT yard, accepted, committed_at::float8 AS committed_at
        FROM inventory.crawl_publication
        WHERE source='urgiis'
        ORDER BY yard`;

      expect(rows).toEqual([
        { yard: "dings", accepted: 380, committed_at: dingsReceipt.committedAt },
        { yard: "fitz", accepted: 190, committed_at: fitzReceipt.committedAt },
      ]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("whole-source multi-yard urgiis publish matches legacy previousSourceCensus when all yards are accepted", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;

      const { previousSourceCensus, scopedSourcePreviousPublishedAt } = yield* Effect.promise(
        () => import("./baseline.ts"),
      );

      const day = "2026-12-27";
      const tSeed = Date.parse("2026-12-26T04:30:00Z");
      const tRunStart = Date.parse(`${day}T04:00:00Z`);
      const tRunPub = Date.parse(`${day}T04:30:00Z`);
      const arrivalIso = `${day}T03:00:00.000Z`;

      yield* seedSourceCensusBaseline({
        source: "urgiis",
        runId: "urg-seed-mono",
        publishedAt: tSeed,
        accepted: 570,
        sha256: "c".repeat(64),
        yards: [
          { code: "dings", accepted: 380 },
          { code: "fitz", accepted: 190 },
        ],
      });

      const wholeSourceYards = [
        { code: "dings", disposition: "accepted" },
        { code: "fitz", disposition: "accepted" },
      ] as const;

      // Before publish: scopedSourcePreviousPublishedAt equals previousSourceCensus.publishedAt.
      const prevLegacy = yield* previousSourceCensus("urgiis");
      const prevScoped = yield* scopedSourcePreviousPublishedAt("urgiis", wholeSourceYards);
      expect(prevScoped).toBe(prevLegacy.publishedAt);
      expect(prevScoped).toBe(tSeed);

      const makeUrgYard = (code: string): CensusYard => ({ ...makeYard(code), source: "urgiis" });

      const makeUrgVehicle = (code: string, prefix: string, index: number): CensusVehicle => ({
        ...makeVehicle(code, prefix, index, arrivalIso),
        source: "urgiis",
      });

      const dingsCars = Array.from({ length: 380 }, (_, i) =>
        makeUrgVehicle("dings", "1UMDG", i + 1),
      );

      const fitzCars = Array.from({ length: 190 }, (_, i) =>
        makeUrgVehicle("fitz", "1UMFT", i + 1),
      );

      const part: CensusPart = {
        ordinal: 0,
        yards: [makeUrgYard("dings"), makeUrgYard("fitz")],
        vehicles: [...dingsCars, ...fitzCars],
        observed: [...dingsCars, ...fitzCars].map((v) => ({
          vin: v.vin,
          locationCode: v.locationCode,
        })),
        raw: 570,
        processed: 570,
        rejected: 0,
      };

      const digest = censusPartDigest(part);

      const id: CensusIdentity = {
        source: "urgiis",
        day,
        runId: `cf-urgiis-${day}-mono`,
        closureSha256: closureSha("urgiis", day, `cf-urgiis-${day}-mono`, [digest]),
      };

      yield* openSourceCensus({
        ...id,
        startedAt: tRunStart,
        ordinaryClock: { commitStartedAt: tRunPub - 1_000, publishedAt: tRunPub },
        priorAccepted: 0,
        parts: [digest],
        yards: wholeSourceYards,
        expected: { raw: 570, processed: 570, rejected: 0, unique: 570 },
      });
      yield* stageSourceCensusPart(id, part);
      const receipt = yield* publishSourceCensus(id);
      expect(receipt.accepted).toBe(570);

      // After whole-source publish: scopedSourcePreviousPublishedAt still equals previousSourceCensus.
      const afterLegacy = yield* previousSourceCensus("urgiis");
      const afterScoped = yield* scopedSourcePreviousPublishedAt("urgiis", wholeSourceYards);
      expect(afterScoped).toBe(afterLegacy.publishedAt);
      expect(afterScoped).toBe(tRunPub);

      const rows = yield* sql<{ yard: string; accepted: number; committed_at: number }>`
        SELECT yard, accepted, committed_at::float8 AS committed_at
        FROM inventory.crawl_publication
        WHERE source='urgiis'
        ORDER BY yard`;

      expect(rows).toEqual([
        { yard: "dings", accepted: 380, committed_at: receipt.committedAt },
        { yard: "fitz", accepted: 190, committed_at: receipt.committedAt },
      ]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
