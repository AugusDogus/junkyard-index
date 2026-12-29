import { PgliteClient } from "@effect/sql-pglite";
import { inventoryVin } from "@junkyard-index/crawlers/engine/public";
import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { AlertRequest, matchAlert } from "@junkyard-index/search/alert-match";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createVehicleMatch } from "@junkyard-index/search/vehicle-match";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { describe, expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { indexSearchFilters } from "../migrations/search-filters.ts";
import { indexSearchGeoPoint } from "../migrations/search-geo-point.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { createSearch } from "../migrations/search.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { isCanonicalUppercaseVin, normalizeCaseBStock, selectPromotions } from "./changes.ts";
import type { CensusPlan, CensusVehicle, CensusYard } from "./contracts.ts";
import { reconcileYardInventory } from "./reconcile-yard.ts";
import { nonCanonicalLiveSql, reconcileCensusYards } from "./yard-pages.ts";

const DAY_MS = 86_400_000;
const DAY_1 = Date.parse("2026-12-01T12:00:00Z");
const DAY_2 = DAY_1 + DAY_MS;

const YARD: CensusYard = {
  source: "pullnsave",
  code: "yard-1",
  name: "Pull-N-Save Yard 1",
  operator: "Pull-N-Save",
  address: "200 Salvage Way",
  city: "Phoenix",
  state: "AZ",
  postalCode: "85001",
  lat: 33.45,
  lng: -112.07,
  websiteUrl: "https://pullnsave.example",
  phone: null,
  email: null,
};

function syntheticKey(yardId: string, gen = 1): string {
  const key = VehicleKey.format({ source: YARD.source, yard: YARD.code, yardId, gen });

  if (key === null) throw new Error(`Invalid yardId: ${yardId}`);

  return key;
}

function makeVehicle(overrides: Partial<CensusVehicle> & { readonly vin: string }): CensusVehicle {
  return {
    source: YARD.source,
    year: 2017,
    make: "Chevrolet",
    model: "Malibu",
    color: "Silver",
    stockNumber: "STK-001",
    imageUrl: null,
    availableDate: "2026-12-01",
    locationCode: YARD.code,
    locationName: YARD.name,
    locationCity: YARD.city,
    state: "Arizona",
    stateAbbr: "AZ",
    lat: 33.45,
    lng: -112.07,
    section: null,
    row: "A1",
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
    ...overrides,
  };
}

const setupSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createSearch;
  yield* indexSearchFilters;
  yield* indexSearchGeoPoint;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* addPackedSearchCards;
  yield* createVehicleMatch;
  yield* createYardPoints;
  yield* createVehicleObservation;
  yield* createSourceCensus;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES(true, repeat('0', 64), 12, 0, 0, 0)`;
  yield* sql`INSERT INTO inventory.yard_arrival_baseline(source, location_code, established_at)
    VALUES(${YARD.source}, ${YARD.code}, ${DAY_1 - DAY_MS})`;
});

function publishYard(vehicles: readonly CensusVehicle[], claimMs: number) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      reconcileYardInventory(
        {
          yards: [YARD],
          vehicles,
          observedVins: vehicles.map((v) => v.vin),
        },
        claimMs,
        { source: YARD.source, code: YARD.code, keepsOwner: () => false },
      ),
    );
  });
}

function queryAlerts(lastCheckedAtMs: number, checkedThroughMs: number) {
  return Effect.gen(function* () {
    const request = yield* Schema.decodeUnknownEffect(AlertRequest)({
      query: "",
      filters: {},
      hiddenSources: [],
      lastCheckedAtMs,
      checkedThroughMs,
    });

    return yield* matchAlert(request);
  });
}

function runDb<A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) {
  return Effect.runPromise(effect.pipe(Effect.provide(PgliteClient.layer({}))));
}

describe("non-canonical VIN rekeying", () => {
  test("carries over mixed-case VINs, I/O/Q check-digit repairs, and non-canonical stubs to ~nv1: with 0 departures, 0 search duplicates, and 0 false matchAlert hits", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        // Seed decode for Dodge -> RAM so we verify source_make matching in both directions.
        yield* sql`INSERT INTO inventory.vin_decode_cache(pattern, data, updated_at)
          VALUES('v2:1C6RR7LTJS:2018', ${JSON.stringify({ make: "RAM", model: "1500", year: 2018, trim: "Big Horn" })}::jsonb, ${DAY_1})`;

        // Seed Day 1 without baseline first for one yard_backfill row, then add arrival rows.
        yield* sql`DELETE FROM inventory.yard_arrival_baseline WHERE source=${YARD.source} AND location_code=${YARD.code}`;

        const mixedBackfillOld = "1G1AD5f52A7149231";
        const mixedBackfillNew = "1G1AD5F52A7149231";

        yield* publishYard(
          [
            makeVehicle({
              vin: mixedBackfillOld,
              stockNumber: null,
              year: 2010,
              make: "Chevrolet",
              model: "Cobalt",
            }),
          ],
          DAY_1,
        );

        const mixedArrivalOld = "2G1FB1ED2B912345a";
        const mixedArrivalNew = "2G1FB1ED2B912345A";
        const typoOOld = "1G1ZB5STOHF123456";
        const typoONew = "1G1ZB5ST0HF123456";
        const typoIOld = "1C6RR7LTOJS00000I";
        const typoINew = "1C6RR7LT0JS000001";
        const typoQOld = "1FA6P8CF5H520000Q";
        const typoQNew = "1FA6P8CF5H5200000";
        const stubOld = "12345TRUNC";
        const stubNew = syntheticKey("STK-42", 1);
        const zerosOld = "00000000000000000";
        const zerosNew = syntheticKey("STK-ZERO", 1);

        const day1Active = [
          makeVehicle({
            vin: mixedBackfillOld,
            stockNumber: null,
            year: 2010,
            make: "Chevrolet",
            model: "Cobalt",
          }),
          makeVehicle({
            vin: mixedArrivalOld,
            stockNumber: "PA-2",
            year: 2011,
            make: "Chevrolet",
            model: "Camaro",
            availableDate: null,
          }),
          makeVehicle({
            vin: typoOOld,
            stockNumber: "PNS-O1",
            year: 2017,
            make: "Chevrolet",
            model: "Malibu",
          }),
          makeVehicle({
            vin: typoIOld,
            stockNumber: "PNS-I1",
            year: 2018,
            make: "Dodge",
            model: "1500",
          }),
          makeVehicle({
            vin: typoQOld,
            stockNumber: "PNS-Q1",
            year: 2017,
            make: "Ford",
            model: "Mustang",
          }),
          makeVehicle({
            vin: stubOld,
            stockNumber: "STK-42",
            year: 2015,
            make: "RAM",
            sourceMake: "Dodge",
            model: "1500",
            availableDate: null,
          }),
          makeVehicle({
            vin: zerosOld,
            stockNumber: "STK-ZERO",
            year: 2016,
            make: "Toyota",
            model: "Camry",
          }),
        ];

        const day1Second = DAY_1 + 1_000;
        yield* publishYard(day1Active, day1Second);

        // Attach vehicle_observation rows to verify atomic observation transfer across all 3 types.
        const obsAt = day1Second + 500;
        yield* sql`INSERT INTO inventory.vehicle_observation(vin, observed_at)
          VALUES (${mixedArrivalOld}, ${obsAt}), (${typoIOld}, ${obsAt}), (${stubOld}, ${obsAt})`;

        // Day 2: crawler cutover normalizes all 7 legacy keys + adds 1 genuine new arrival.
        const genuineNewVin = "2T1BURHE0JC000001";

        const res = yield* publishYard(
          [
            makeVehicle({
              vin: mixedBackfillNew,
              stockNumber: null,
              year: 2010,
              make: "Chevrolet",
              model: "Cobalt",
            }),
            makeVehicle({
              vin: mixedArrivalNew,
              stockNumber: "PA-2",
              year: 2011,
              make: "Chevrolet",
              model: "Camaro",
              availableDate: null,
            }),
            makeVehicle({
              vin: typoONew,
              stockNumber: "pns-o1",
              year: 2017,
              make: "Chevy",
              model: "Malibu",
            }),
            makeVehicle({
              vin: typoINew,
              stockNumber: "pns-i1",
              year: 2018,
              make: "Dodge",
              model: "1500",
            }),
            makeVehicle({
              vin: typoQNew,
              stockNumber: "PNS-Q1",
              year: 2017,
              make: "Ford",
              model: "Mustang",
            }),
            makeVehicle({
              vin: stubNew,
              stockNumber: "stk-42",
              year: 2015,
              make: "Dodge",
              model: "1500",
              availableDate: null,
            }),
            makeVehicle({
              vin: zerosNew,
              stockNumber: "STK-ZERO",
              year: 2016,
              make: "Toyota",
              model: "Camry",
            }),
            makeVehicle({
              vin: genuineNewVin,
              stockNumber: "NEW-99",
              year: 2018,
              make: "Toyota",
              model: "Corolla",
              availableDate: "2026-12-02",
            }),
          ],
          DAY_2,
        );

        expect(res.promoted).toBe(7);
        expect(res.markedMissing).toBe(0);
        expect(res.deleted).toBe(0);

        const inv = yield* sql<{
          vin: string;
          first_seen_at: number;
          first_sighting: string;
          observed_arrival_at: number | null;
          last_seen_at: number;
          missing_since_at: number | null;
        }>`SELECT vin, first_seen_at::float8 AS first_seen_at, first_sighting,
          observed_arrival_at::float8 AS observed_arrival_at, last_seen_at::float8 AS last_seen_at,
          missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle ORDER BY vin`;

        expect(inv).toEqual([
          {
            vin: typoINew,
            first_seen_at: day1Second,
            first_sighting: "arrival",
            observed_arrival_at: null,
            last_seen_at: DAY_2,
            missing_since_at: null,
          },
          {
            vin: typoQNew,
            first_seen_at: day1Second,
            first_sighting: "arrival",
            observed_arrival_at: null,
            last_seen_at: DAY_2,
            missing_since_at: null,
          },
          {
            vin: mixedBackfillNew,
            first_seen_at: DAY_1,
            first_sighting: "yard_backfill",
            observed_arrival_at: null,
            last_seen_at: DAY_2,
            missing_since_at: null,
          },
          {
            vin: typoONew,
            first_seen_at: day1Second,
            first_sighting: "arrival",
            observed_arrival_at: null,
            last_seen_at: DAY_2,
            missing_since_at: null,
          },
          {
            vin: mixedArrivalNew,
            first_seen_at: day1Second,
            first_sighting: "arrival",
            observed_arrival_at: day1Second,
            last_seen_at: DAY_2,
            missing_since_at: null,
          },
          {
            vin: genuineNewVin,
            first_seen_at: DAY_2,
            first_sighting: "arrival",
            observed_arrival_at: null,
            last_seen_at: DAY_2,
            missing_since_at: null,
          },
          {
            vin: stubNew,
            first_seen_at: day1Second,
            first_sighting: "arrival",
            observed_arrival_at: day1Second,
            last_seen_at: DAY_2,
            missing_since_at: null,
          },
          {
            vin: zerosNew,
            first_seen_at: day1Second,
            first_sighting: "arrival",
            observed_arrival_at: null,
            last_seen_at: DAY_2,
            missing_since_at: null,
          },
        ]);

        // Zero false departures in inventory.vehicle_departure!
        const departures = yield* sql<{ vin: string }>`SELECT vin FROM inventory.vehicle_departure`;
        expect(departures).toEqual([]);

        // Observations transferred atomically to the new keys.
        const observations = yield* sql<{ vin: string; observed_at: number }>`
          SELECT vin, observed_at::float8 AS observed_at FROM inventory.vehicle_observation ORDER BY vin`;

        expect(observations).toEqual([
          { vin: typoINew, observed_at: obsAt },
          { vin: mixedArrivalNew, observed_at: obsAt },
          { vin: stubNew, observed_at: obsAt },
        ]);

        // search.vehicle and search.vehicle_match have 0 duplicate rows and 0 old keys.
        const searchVins = (yield* sql<{
          vin: string;
        }>`SELECT vin FROM search.vehicle ORDER BY vin`).map((r) => r.vin);

        const matchVins = (yield* sql<{
          vin: string;
        }>`SELECT vin FROM search.vehicle_match ORDER BY vin`).map((r) => r.vin);

        expect(searchVins).toEqual(inv.map((r) => r.vin));
        expect(matchVins).toEqual(inv.map((r) => r.vin));

        // search.vehicle keeps yard_backfill alert_eligible = false.
        const [backfillSearch] = yield* sql<{ alert_eligible: boolean }>`
          SELECT alert_eligible FROM search.vehicle WHERE vin = ${mixedBackfillNew}`;

        expect(backfillSearch?.alert_eligible).toBe(false);

        // matchAlert after Day 1 produces ONLY the 1 genuine new arrival (0 false buyer alerts).
        const alertResult = yield* queryAlerts(day1Second, DAY_2);
        expect(alertResult.matchedCount).toBe(1);
        expect(alertResult.vehicles.map((v) => v.vin)).toEqual([genuineNewVin]);
      }),
    );
  });

  test("enforces safety invariants and ambiguity guards (canonical 17-char and pre-1981 VINs never rekey; ambiguous, blank-stock, still-observed, missing, and already-active targets fail safe)", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const canonical17 = "1HGCM82633A004352";
        const canonicalPre81 = "3R67F100001";
        const mixedValid = "1G1AD5f52A7149231";
        const ambigPrior1 = "STUB-AMBIG-1";
        const ambigPrior2 = "STUB-AMBIG-2";
        const ambigMixed1 = "2G1FB1ED2B912345a";
        const ambigMixed2 = "2G1FB1ED2b912345A";
        const ambigIncomingPrior = "STUB-IN-1";
        const blankStockPrior = "STUB-NO-STK";
        const stillObservedPrior = "STUB-OBS-1";
        const missingPrior = "STUB-MISS-1";
        const alreadyActiveOld = "1FA6P8CF5H520000o";
        const alreadyActiveTarget = "1FA6P8CF5H5200000";

        // Day 1: seed missingPrior so we can mark it missing before Day 2.
        yield* publishYard(
          [
            makeVehicle({
              vin: canonical17,
              stockNumber: "CAN-17",
              year: 2018,
              make: "Honda",
              model: "Civic",
            }),
            makeVehicle({
              vin: missingPrior,
              stockNumber: "MISS-1",
              year: 2014,
              make: "Ford",
              model: "Focus",
            }),
          ],
          DAY_1 - 2_000,
        );

        // Mark missingPrior missing while seeding all other active prior rows.
        yield* publishYard(
          [
            makeVehicle({
              vin: canonical17,
              stockNumber: "CAN-17",
              year: 2018,
              make: "Honda",
              model: "Civic",
            }),
            makeVehicle({
              vin: canonicalPre81,
              stockNumber: "CAN-75",
              year: 1975,
              make: "Ford",
              model: "Mustang",
            }),
            makeVehicle({
              vin: mixedValid,
              stockNumber: "MIX-1",
              year: 2010,
              make: "Chevrolet",
              model: "Cobalt",
            }),
            makeVehicle({
              vin: ambigPrior1,
              stockNumber: "DUP-PRIOR",
              year: 2016,
              make: "Nissan",
              model: "Altima",
            }),
            makeVehicle({
              vin: ambigPrior2,
              stockNumber: "DUP-PRIOR",
              year: 2016,
              make: "Nissan",
              model: "Sentra",
            }),
            makeVehicle({
              vin: ambigMixed1,
              stockNumber: "DUP-MIX-1",
              year: 2011,
              make: "Chevrolet",
              model: "Camaro",
            }),
            makeVehicle({
              vin: ambigMixed2,
              stockNumber: "DUP-MIX-2",
              year: 2011,
              make: "Chevrolet",
              model: "Camaro",
            }),
            makeVehicle({
              vin: ambigIncomingPrior,
              stockNumber: "DUP-IN",
              year: 2015,
              make: "Mazda",
              model: "3",
            }),
            makeVehicle({
              vin: blankStockPrior,
              stockNumber: "   ",
              year: 2016,
              make: "Kia",
              model: "Optima",
            }),
            makeVehicle({
              vin: stillObservedPrior,
              stockNumber: "OBS-1",
              year: 2017,
              make: "Subaru",
              model: "Outback",
            }),
            makeVehicle({
              vin: alreadyActiveOld,
              stockNumber: "ACT-1",
              year: 2017,
              make: "Ford",
              model: "Mustang",
            }),
            makeVehicle({
              vin: alreadyActiveTarget,
              stockNumber: "ACT-1",
              year: 2017,
              make: "Ford",
              model: "Mustang",
            }),
          ],
          DAY_1,
        );

        // Day 2: attempt every forbidden/ambiguous transition at once.
        const res = yield* publishYard(
          [
            // Valid canonical 17-char VIN must NEVER rekey to ~nv1: or another VIN.
            makeVehicle({
              vin: syntheticKey("CAN-17", 1),
              stockNumber: "CAN-17",
              year: 2018,
              make: "Honda",
              model: "Civic",
            }),
            // Valid canonical pre-1981 VIN must NEVER rekey to another VIN or ~nv1:.
            makeVehicle({
              vin: "3R67F100002",
              stockNumber: "CAN-75",
              year: 1975,
              make: "Ford",
              model: "Mustang",
            }),
            // Mixed-case valid VIN must NEVER rekey via Case B to a different VIN or ~nv1:.
            makeVehicle({
              vin: syntheticKey("MIX-1", 1),
              stockNumber: "MIX-1",
              year: 2010,
              make: "Chevrolet",
              model: "Cobalt",
            }),
            // Ambiguous: 2 prior non-canonical rows share (DUP-PRIOR, 2016, Nissan).
            makeVehicle({
              vin: syntheticKey("DUP-PRIOR", 1),
              stockNumber: "DUP-PRIOR",
              year: 2016,
              make: "Nissan",
              model: "Altima",
            }),
            // Ambiguous: 2 prior mixed-case variants map to the same uppercase VIN.
            makeVehicle({
              vin: "2G1FB1ED2B912345A",
              stockNumber: "DUP-MIX-1",
              year: 2011,
              make: "Chevrolet",
              model: "Camaro",
            }),
            // Ambiguous: 2 incoming cars share (DUP-IN, 2015, Mazda) for 1 prior row.
            makeVehicle({
              vin: "JM1BM1U75F1000001",
              stockNumber: "DUP-IN",
              year: 2015,
              make: "Mazda",
              model: "3",
            }),
            makeVehicle({
              vin: "JM1BM1U75F1000002",
              stockNumber: "DUP-IN",
              year: 2015,
              make: "Mazda",
              model: "3",
            }),
            // Blank stockNumber cannot rekey via Case B.
            makeVehicle({
              vin: "5XXGT4L36GG000001",
              stockNumber: "   ",
              year: 2016,
              make: "Kia",
              model: "Optima",
            }),
            // Prior non-canonical row STILL observed under its old key -> must not rekey.
            makeVehicle({
              vin: stillObservedPrior,
              stockNumber: "OBS-1",
              year: 2017,
              make: "Subaru",
              model: "Outback",
            }),
            makeVehicle({
              vin: syntheticKey("OBS-1", 1),
              stockNumber: "OBS-1",
              year: 2017,
              make: "Subaru",
              model: "Outback",
            }),
            // Already-missing prior row -> must not rekey.
            makeVehicle({
              vin: syntheticKey("MISS-1", 1),
              stockNumber: "MISS-1",
              year: 2014,
              make: "Ford",
              model: "Focus",
            }),
            // Target key already active in the yard -> must not rekey.
            makeVehicle({
              vin: alreadyActiveTarget,
              stockNumber: "ACT-1",
              year: 2017,
              make: "Ford",
              model: "Mustang",
            }),
          ],
          DAY_2,
        );

        expect(res.promoted).toBe(0);

        // Every newly introduced key must get a fresh first_seen_at = DAY_2.
        const newKeys = [
          syntheticKey("CAN-17", 1),
          "3R67F100002",
          syntheticKey("MIX-1", 1),
          syntheticKey("DUP-PRIOR", 1),
          "2G1FB1ED2B912345A",
          "JM1BM1U75F1000001",
          "JM1BM1U75F1000002",
          "5XXGT4L36GG000001",
          syntheticKey("OBS-1", 1),
          syntheticKey("MISS-1", 1),
        ];

        const rows = yield* sql<{ vin: string; first_seen_at: number }>`
          SELECT vin, first_seen_at::float8 AS first_seen_at FROM inventory.vehicle
          WHERE vin IN (SELECT jsonb_array_elements_text(${JSON.stringify(newKeys)}::jsonb))
          ORDER BY vin`;

        expect(rows).toHaveLength(newKeys.length);

        for (const row of rows) expect(row.first_seen_at).toBe(DAY_2);
      }),
    );
  });

  test("paged reconcileCensusYards across 2,001+ rows handles both ASCII page-break directions with 0 false departures, 0 duplicates, exact facets, and 0 false matchAlert hits", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const stageAndReconcile = (
          runId: string,
          day: string,
          claimMs: number,
          vehicles: readonly CensusVehicle[],
        ) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const plan: CensusPlan = {
                source: YARD.source,
                day,
                runId,
                closureSha256: "e".repeat(64),
                startedAt: claimMs - 1_000,
                priorAccepted: vehicles.length,
                yards: [{ code: YARD.code, disposition: "accepted" }],
                parts: ["e".repeat(64)],
                expected: {
                  raw: vehicles.length,
                  processed: vehicles.length,
                  rejected: 0,
                  unique: vehicles.length,
                },
              };

              yield* sql`INSERT INTO inventory.source_census(source,day,run_id,closure_sha256,plan)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${"e".repeat(64)},${JSON.stringify(plan)}::jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_yard(source,day,run_id,code,ordinal,data)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${YARD.code},0,${JSON.stringify(YARD)}::jsonb)`;

              const rows = vehicles.map((v, idx) => ({ vin: v.vin, position: idx, data: v }));

              yield* sql`INSERT INTO inventory.source_census_vehicle(source,day,run_id,vin,code,ordinal,position,data)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${YARD.code},0,r.position,r.data
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_observation(source,day,run_id,vin,code)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${YARD.code}
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;

              return yield* reconcileCensusYards(plan, claimMs);
            }),
          );

        // 2,000 filler canonical VINs (1AA...) force a 2,000-row page break between 0* / 1* (Page 1) and 9* / ~nv1: (Page 2).
        const fillers = Array.from({ length: 2_000 }, (_, i) =>
          makeVehicle({
            vin: `1AA00000000${String(i + 1).padStart(6, "0")}`,
            stockNumber: `FIL-${i + 1}`,
            year: 2015,
            make: "Ford",
            model: "Focus",
          }),
        );

        // Direction 1 (from_vin on Page 1 < to_vin on Page 2): raw stub -> ~nv1:
        const stubPage1 = "0AC_TRUNC_STUB";
        const synthPage2 = syntheticKey("P-STUB", 1);
        // Direction 2 (to_vin on Page 1 < from_vin on Page 2): mixed-case & I/O/Q repair
        const mixedOld = "0AB0000000000000a";
        const mixedNew = "0AB0000000000000A";
        const typoOld = "0AD0000000000000O";
        const typoNew = "0AD00000000000000";
        // Existing ~nv1: -> real VIN promotion across page break still preserved!
        const synthOld = syntheticKey("P-PROMO", 1);
        const promoRealVin = "0AA00000000000001";
        // Non-canonical row STILL observed under old key on Day 2 must NOT rekey!
        const keptRawVin = "0AE_STILL_HERE";
        // Genuine new arrival on Day 2
        const genuineNewVin = "9ZZ00000000000001";

        yield* stageAndReconcile("run-page-1", "2026-12-01", DAY_1, [
          makeVehicle({
            vin: stubPage1,
            stockNumber: "P-STUB",
            year: 2016,
            make: "Toyota",
            model: "Camry",
          }),
          makeVehicle({
            vin: mixedOld,
            stockNumber: null,
            year: 2012,
            make: "Chevrolet",
            model: "Cruze",
          }),
          makeVehicle({
            vin: typoOld,
            stockNumber: "P-TYPO",
            year: 2017,
            make: "Honda",
            model: "Civic",
          }),
          makeVehicle({
            vin: keptRawVin,
            stockNumber: "P-KEPT",
            year: 2014,
            make: "Nissan",
            model: "Sentra",
          }),
          ...fillers,
          makeVehicle({
            vin: synthOld,
            stockNumber: "P-PROMO",
            year: 2018,
            make: "Subaru",
            model: "Outback",
          }),
        ]);

        yield* stageAndReconcile("run-page-2", "2026-12-02", DAY_2, [
          makeVehicle({
            vin: promoRealVin,
            stockNumber: "P-PROMO",
            year: 2018,
            make: "Subaru",
            model: "Outback",
          }),
          makeVehicle({
            vin: mixedNew,
            stockNumber: null,
            year: 2012,
            make: "Chevrolet",
            model: "Cruze",
          }),
          makeVehicle({
            vin: typoNew,
            stockNumber: "P-TYPO",
            year: 2017,
            make: "Honda",
            model: "Civic",
          }),
          makeVehicle({
            vin: keptRawVin,
            stockNumber: "P-KEPT",
            year: 2014,
            make: "Nissan",
            model: "Sentra",
          }),
          ...fillers,
          makeVehicle({
            vin: genuineNewVin,
            stockNumber: "P-NEW",
            year: 2019,
            make: "Mazda",
            model: "CX-5",
            availableDate: "2026-12-02",
          }),
          makeVehicle({
            vin: synthPage2,
            stockNumber: "P-STUB",
            year: 2016,
            make: "Toyota",
            model: "Camry",
          }),
          // Same stock/year/make as keptRawVin, which is STILL observed -> must NOT rekey keptRawVin.
          makeVehicle({
            vin: syntheticKey("P-KEPT", 1),
            stockNumber: "P-KEPT",
            year: 2014,
            make: "Nissan",
            model: "Sentra",
          }),
        ]);

        const trackedVins = [
          stubPage1,
          synthPage2,
          mixedOld,
          mixedNew,
          typoOld,
          typoNew,
          synthOld,
          promoRealVin,
          keptRawVin,
          syntheticKey("P-KEPT", 1),
          genuineNewVin,
        ];

        const inv = yield* sql<{
          vin: string;
          first_seen_at: number;
          missing_since_at: number | null;
        }>`SELECT vin, first_seen_at::float8 AS first_seen_at, missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle
          WHERE vin IN (SELECT jsonb_array_elements_text(${JSON.stringify(trackedVins)}::jsonb))
          ORDER BY vin`;

        expect(inv).toEqual([
          { vin: promoRealVin, first_seen_at: DAY_1, missing_since_at: null },
          { vin: mixedNew, first_seen_at: DAY_1, missing_since_at: null },
          { vin: typoNew, first_seen_at: DAY_1, missing_since_at: null },
          { vin: keptRawVin, first_seen_at: DAY_1, missing_since_at: null },
          { vin: genuineNewVin, first_seen_at: DAY_2, missing_since_at: null },
          { vin: syntheticKey("P-KEPT", 1), first_seen_at: DAY_2, missing_since_at: null },
          { vin: synthPage2, first_seen_at: DAY_1, missing_since_at: null },
        ]);

        // Only the retired ~nv1: generation-history key is in vehicle_departure; 0 false departures for non-canonical rekeys!
        const departures = yield* sql<{ vin: string }>`
          SELECT vin FROM inventory.vehicle_departure ORDER BY vin`;

        expect(departures).toEqual([{ vin: synthOld }]);

        // Exact 1-to-1 parity across inventory.vehicle, search.vehicle, search.vehicle_match, and search.facet_count.
        const [counts] = yield* sql<{
          inv: number;
          search: number;
          match: number;
          facets: number;
        }>`SELECT
          (SELECT count(*)::int FROM inventory.vehicle) AS inv,
          (SELECT count(*)::int FROM search.vehicle) AS search,
          (SELECT count(*)::int FROM search.vehicle_match) AS match,
          (SELECT coalesce(sum(vehicles), 0)::int FROM search.facet_count) AS facets`;

        expect(counts).toEqual({ inv: 2_007, search: 2_007, match: 2_007, facets: 2_007 });

        // matchAlert returns ONLY the 2 genuinely new Day 2 rows (genuineNewVin + synthetic P-KEPT) and 0 false alerts for rekeys!
        const alerts = yield* queryAlerts(DAY_1, DAY_2);
        expect(alerts.matchedCount).toBe(2);
        expect(
          alerts.vehicles
            .map((v) => ({ vin: v.vin, stockNumber: v.stockNumber }))
            .sort((a, b) => (a.stockNumber ?? "").localeCompare(b.stockNumber ?? "")),
        ).toEqual([
          { vin: "", stockNumber: "P-KEPT" },
          { vin: genuineNewVin, stockNumber: "P-NEW" },
        ]);
      }),
    );
  });

  test("rejects placeholder stock numbers and yard-wide stock collisions in both unpaged and paged reconciliation, alerting new arrivals", async () => {
    for (const bad of [
      "N/A",
      "na",
      "NONE",
      "NULL",
      "UNKNOWN",
      "OTHER",
      "TBD",
      "-",
      "---",
      "0",
      "000",
    ])
      expect(normalizeCaseBStock(bad)).toBeNull();
    expect(normalizeCaseBStock("LOT-A")).toBe("LOT-A");
    expect(normalizeCaseBStock("0042")).toBe("0042");

    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const stageAndReconcile = (
          runId: string,
          day: string,
          claimMs: number,
          yard: CensusYard,
          vehicles: readonly CensusVehicle[],
        ) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const plan: CensusPlan = {
                source: yard.source,
                day,
                runId,
                closureSha256: "f".repeat(64),
                startedAt: claimMs - 1_000,
                priorAccepted: vehicles.length,
                yards: [{ code: yard.code, disposition: "accepted" }],
                parts: ["f".repeat(64)],
                expected: {
                  raw: vehicles.length,
                  processed: vehicles.length,
                  rejected: 0,
                  unique: vehicles.length,
                },
              };

              yield* sql`INSERT INTO inventory.source_census(source,day,run_id,closure_sha256,plan)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${"f".repeat(64)},${JSON.stringify(plan)}::jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_yard(source,day,run_id,code,ordinal,data)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${yard.code},0,${JSON.stringify(yard)}::jsonb)`;

              const rows = vehicles.map((v, idx) => ({ vin: v.vin, position: idx, data: v }));

              yield* sql`INSERT INTO inventory.source_census_vehicle(source,day,run_id,vin,code,ordinal,position,data)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${yard.code},0,r.position,r.data
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_observation(source,day,run_id,vin,code)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${yard.code}
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;

              return yield* reconcileCensusYards(plan, claimMs);
            }),
          );

        // Unpaged (reconcileYardInventory) on yard-1:
        // (a) stub with stock "N/A" leaves on same day a new real car with stock "N/A" arrives
        // (b) stub + canonical active car share "LOT-A" while a new car arrives with "LOT-A"
        // (c) stub alone on Day 1 with "LOT-B" while Day 2 has canonical car + new arrival sharing "LOT-B"
        const naNewVin = "1HGCM82633A004352";
        const lotACanonical = "2T1BURHE0JC000001";
        const lotANewVin = "2T1BURHE0JC000002";
        const lotBCanonical = "3GNAXUEV5JL000003";
        const lotBNewVin = "3GNAXUEV5JL000004";

        yield* publishYard(
          [
            makeVehicle({
              vin: "STUB-NA-1",
              stockNumber: "N/A",
              year: 2018,
              make: "Honda",
              model: "Civic",
            }),
            makeVehicle({
              vin: "STUB-LOTA-1",
              stockNumber: "LOT-A",
              year: 2018,
              make: "Toyota",
              model: "Corolla",
            }),
            makeVehicle({
              vin: lotACanonical,
              stockNumber: " lot-a ",
              year: 2015,
              make: "Ford",
              model: "Focus",
            }),
            makeVehicle({
              vin: "STUB-LOTB-1",
              stockNumber: "LOT-B",
              year: 2018,
              make: "Chevrolet",
              model: "Equinox",
            }),
            makeVehicle({
              vin: lotBCanonical,
              stockNumber: "OLD-B",
              year: 2018,
              make: "Chevrolet",
              model: "Malibu",
            }),
          ],
          DAY_1,
        );

        const unpagedRes = yield* publishYard(
          [
            makeVehicle({
              vin: naNewVin,
              stockNumber: "n/a",
              year: 2018,
              make: "Honda",
              model: "Civic",
              availableDate: "2026-12-02",
            }),
            makeVehicle({
              vin: lotACanonical,
              stockNumber: "LOT-A",
              year: 2015,
              make: "Ford",
              model: "Focus",
            }),
            makeVehicle({
              vin: lotANewVin,
              stockNumber: "LOT-A",
              year: 2018,
              make: "Toyota",
              model: "Corolla",
              availableDate: "2026-12-02",
            }),
            makeVehicle({
              vin: lotBCanonical,
              stockNumber: "LOT-B",
              year: 2018,
              make: "Chevrolet",
              model: "Malibu",
            }),
            makeVehicle({
              vin: lotBNewVin,
              stockNumber: "lot-b",
              year: 2018,
              make: "Chevrolet",
              model: "Equinox",
              availableDate: "2026-12-02",
            }),
          ],
          DAY_2,
        );

        expect(unpagedRes.promoted).toBe(0);

        const unpagedAlerts = yield* queryAlerts(DAY_1, DAY_2);
        expect(unpagedAlerts.matchedCount).toBe(3);
        expect(unpagedAlerts.vehicles.map((v) => v.vin).sort()).toEqual([
          naNewVin,
          lotANewVin,
          lotBNewVin,
        ]);

        // Paged (reconcileCensusYards -> planYardPromotions) on yard-2 exercises the SQL yard-wide stock collision guard.
        const yard2: CensusYard = { ...YARD, code: "yard-2", name: "Pull-N-Save Yard 2" };
        yield* sql`INSERT INTO inventory.yard_arrival_baseline(source, location_code, established_at)
          VALUES(${yard2.source}, ${yard2.code}, ${DAY_1 - DAY_MS})`;

        const y2NaNewVin = "1FA6P8CF5H5200001";
        const y2LotACanonical = "5YJ3E1EA7JF000001";
        const y2LotANewVin = "5YJ3E1EA7JF000002";
        const y2LotBCanonical = "WBA3B1C50DF000001";
        const y2LotBNewVin = "WBA3B1C50DF000002";

        const y2Vehicle = (overrides: Partial<CensusVehicle> & { readonly vin: string }) =>
          makeVehicle({ locationCode: yard2.code, locationName: yard2.name, ...overrides });

        yield* stageAndReconcile("run-col-1", "2026-12-01", DAY_1, yard2, [
          y2Vehicle({
            vin: "Y2-STUB-NA",
            stockNumber: "N/A",
            year: 2017,
            make: "Ford",
            model: "Mustang",
          }),
          y2Vehicle({
            vin: "Y2-STUB-LOTA",
            stockNumber: "LOT-A",
            year: 2018,
            make: "Tesla",
            model: "Model 3",
          }),
          y2Vehicle({
            vin: y2LotACanonical,
            stockNumber: "lot-a",
            year: 2016,
            make: "Ford",
            model: "Escape",
          }),
          y2Vehicle({
            vin: "Y2-STUB-LOTB",
            stockNumber: "LOT-B",
            year: 2013,
            make: "BMW",
            model: "328i",
          }),
          y2Vehicle({
            vin: y2LotBCanonical,
            stockNumber: "UNIQUE-OLD",
            year: 2013,
            make: "BMW",
            model: "320i",
          }),
        ]);

        yield* stageAndReconcile("run-col-2", "2026-12-02", DAY_2, yard2, [
          y2Vehicle({
            vin: y2NaNewVin,
            stockNumber: "N/A",
            year: 2017,
            make: "Ford",
            model: "Mustang",
            availableDate: "2026-12-02",
          }),
          y2Vehicle({
            vin: y2LotACanonical,
            stockNumber: "LOT-A",
            year: 2016,
            make: "Ford",
            model: "Escape",
          }),
          y2Vehicle({
            vin: y2LotANewVin,
            stockNumber: "LOT-A",
            year: 2018,
            make: "Tesla",
            model: "Model 3",
            availableDate: "2026-12-02",
          }),
          y2Vehicle({
            vin: y2LotBCanonical,
            stockNumber: "LOT-B",
            year: 2013,
            make: "BMW",
            model: "320i",
          }),
          y2Vehicle({
            vin: y2LotBNewVin,
            stockNumber: "LOT-B",
            year: 2013,
            make: "BMW",
            model: "328i",
            availableDate: "2026-12-02",
          }),
        ]);

        const y2NewRows = yield* sql<{ vin: string; first_seen_at: number }>`
          SELECT vin, first_seen_at::float8 AS first_seen_at FROM inventory.vehicle
          WHERE vin IN (${y2NaNewVin}, ${y2LotANewVin}, ${y2LotBNewVin}) ORDER BY vin`;

        expect(y2NewRows).toEqual([
          { vin: y2NaNewVin, first_seen_at: DAY_2 },
          { vin: y2LotANewVin, first_seen_at: DAY_2 },
          { vin: y2LotBNewVin, first_seen_at: DAY_2 },
        ]);

        const pagedAlerts = yield* queryAlerts(DAY_1, DAY_2);
        expect(pagedAlerts.matchedCount).toBe(6);
        expect(pagedAlerts.vehicles.map((v) => v.vin).sort()).toEqual(
          [naNewVin, lotANewVin, lotBNewVin, y2NaNewVin, y2LotANewVin, y2LotBNewVin].sort(),
        );
      }),
    );
  });

  test("preserves existing ~nv1: promotion priority when a live ~nv1: row and a non-canonical stub share stock/year/make", () => {
    const synthVin = syntheticKey("SHARED-1", 1);
    const stubVin = "STUB-SHARED-1";
    const realVin = "1HGCM82633A004352";

    const storedBase = {
      source: YARD.source,
      year: 2018,
      make: "Honda",
      model: "Civic",
      source_make: "Honda",
      source_model: "Civic",
      color: "Silver",
      stock_number: "SHARED-1",
      image_url: null,
      available_date: "2026-12-01",
      location_code: YARD.code,
      location_name: YARD.name,
      location_city: YARD.city,
      state: "Arizona",
      state_abbr: "AZ",
      lat: YARD.lat ?? 33.45,
      lng: YARD.lng ?? -112.07,
      section: null,
      row: "A1",
      space: null,
      details_url: null,
      parts_url: null,
      prices_url: null,
      engine: null,
      trim: null,
      transmission: null,
      drive_type: null,
      first_seen_at: DAY_1,
      last_seen_at: DAY_1,
      first_sighting: "arrival" as const,
      missing_since_at: null,
      missing_run_count: 0,
      observed_arrival_at: DAY_1,
    };

    const promoted = selectPromotions(
      [
        makeVehicle({
          vin: realVin,
          stockNumber: "SHARED-1",
          year: 2018,
          make: "Honda",
          model: "Civic",
        }),
      ],
      [
        { ...storedBase, vin: synthVin },
        { ...storedBase, vin: stubVin },
      ],
      { source: YARD.source, code: YARD.code },
      12,
      new Map(),
    );

    expect(promoted.size).toBe(1);
    expect(promoted.get(realVin)?.vin).toBe(synthVin);
  });

  test("SQL nonCanonicalLiveSql matches TypeScript isCanonicalUppercaseVin and crawler inventoryVin across canonical and non-canonical VINs", async () => {
    const cases: readonly {
      readonly vin: string;
      readonly year: number;
      readonly rekeyable: boolean;
    }[] = [
      { vin: "1HGCM82633A004352", year: 2003, rekeyable: false },
      { vin: "1HGCM82633A004352", year: 1975, rekeyable: false },
      { vin: "1G1AD5f52A7149231", year: 2010, rekeyable: true },
      { vin: "1G1ZB5STOHF123456", year: 2017, rekeyable: true },
      { vin: "1C6RR7LTOJS00000I", year: 2018, rekeyable: true },
      { vin: "1FA6P8CF5H520000Q", year: 2017, rekeyable: true },
      { vin: "00000000000000000", year: 2016, rekeyable: true },
      { vin: "11111", year: 1975, rekeyable: true },
      { vin: "3R67F100001", year: 1975, rekeyable: false },
      { vin: "AB123", year: 1886, rekeyable: false },
      { vin: "AB123", year: 1885, rekeyable: true },
      { vin: "1HGCM82633A00435", year: 1980, rekeyable: false },
      { vin: "1HGCM82633A00435", year: 1981, rekeyable: true },
      { vin: "ABCDE", year: 1975, rekeyable: true },
      { vin: "3r67f100001", year: 1975, rekeyable: true },
      { vin: " 1HGCM82633A004352 ", year: 2003, rekeyable: true },
      { vin: "12345TRUNC", year: 2015, rekeyable: true },
      { vin: syntheticKey("PARITY-1", 1), year: 2018, rekeyable: true },
    ];

    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO inventory.yard(source,code,name,operator,address,city,state,postal_code,lat,lng,website_url,phone,email,updated_at)
          VALUES(${YARD.source},${YARD.code},${YARD.name},${YARD.operator},${YARD.address},${YARD.city},${YARD.state},${YARD.postalCode},${YARD.lat},${YARD.lng},${YARD.websiteUrl},${YARD.phone},${YARD.email},${DAY_1})`;

        for (const c of cases) {
          const tsRekeyable = !isCanonicalUppercaseVin(c.vin, c.year);

          const crawlerRekeyable = !(
            inventoryVin(c.vin, String(c.year)) === c.vin && !/^(.)\1+$/u.test(c.vin)
          );

          const [sqlRow] = yield* sql<{ rekeyable: boolean }>`
            SELECT ${nonCanonicalLiveSql(sql)} AS rekeyable
            FROM (VALUES (${c.vin}::text, ${c.year}::integer, NULL::bigint))
              AS v(vin, year, missing_since_at)`;

          expect({ vin: c.vin, year: c.year, rekeyable: tsRekeyable }).toEqual(c);
          expect({ vin: c.vin, year: c.year, rekeyable: crawlerRekeyable }).toEqual(c);
          expect({ vin: c.vin, year: c.year, rekeyable: sqlRow?.rekeyable }).toEqual(c);
        }
      }),
    );
  });

  test("rekeyed non-canonical and mixed-case VINs clear kept_last_seen_at on fresh observation and preserve heartbeat skip and kept freeze semantics", async () => {
    const DAY_3 = DAY_1 + 2 * DAY_MS;
    const DAY_4 = DAY_1 + 3 * DAY_MS;
    const DAY_5 = DAY_1 + 4 * DAY_MS;
    const DAY_6 = DAY_1 + 5 * DAY_MS;
    const DAY_7 = DAY_1 + 6 * DAY_MS;

    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const readState = (vin: string) =>
          Effect.gen(function* () {
            const [row] = yield* sql<{
              first_seen_at: number;
              last_seen_at: number;
              kept_last_seen_at: number | null;
              yard_last_seen_at: number | null;
              effective_last_seen_at: number;
            }>`SELECT v.first_seen_at::float8 AS first_seen_at,
                v.last_seen_at::float8 AS last_seen_at,
                v.kept_last_seen_at::float8 AS kept_last_seen_at,
                y.last_seen_at::float8 AS yard_last_seen_at,
                (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at
              FROM inventory.vehicle v
              JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
              WHERE v.vin = ${vin}`;

            return row;
          });

        const publishWithPreserved = (
          vehicles: readonly CensusVehicle[],
          claimMs: number,
          preservedVins?: ReadonlySet<string>,
        ) =>
          sql.withTransaction(
            reconcileYardInventory(
              {
                yards: [YARD],
                vehicles,
                observedVins: vehicles.map((v) => v.vin),
                preservedVins,
              },
              claimMs,
              { source: YARD.source, code: YARD.code, keepsOwner: () => false },
            ),
          );

        const steadyVin = "1FA6P8CF5H5600001";
        const stubOldVin = "STUB-KEPT-1";
        const stubNewVin = syntheticKey("STK-KEPT-1", 1);
        const mixedOldVin = "1hgcm82633a004352";
        const mixedNewVin = "1HGCM82633A004352";

        const steadyCar = makeVehicle({
          vin: steadyVin,
          stockNumber: "STK-STEADY",
          year: 2019,
          make: "Ford",
          model: "Focus",
        });

        const stubOldCar = makeVehicle({
          vin: stubOldVin,
          stockNumber: "STK-KEPT-1",
          year: 2017,
          make: "Chevrolet",
          model: "Malibu",
        });

        const mixedOldCar = makeVehicle({
          vin: mixedOldVin,
          stockNumber: "STK-MIX-1",
          year: 2017,
          make: "Honda",
          model: "Civic",
        });

        // Day 1: seed non-canonical stub, mixed-case VIN, and steady canonical car.
        yield* publishWithPreserved([steadyCar, stubOldCar, mixedOldCar], DAY_1);

        // Day 2: unchanged re-publish skips all 3 heartbeats and advances yard.last_seen_at.
        const day2 = yield* publishWithPreserved([steadyCar, stubOldCar, mixedOldCar], DAY_2);
        expect(day2.heartbeatSkipped).toBe(3);
        expect(day2.heartbeatUpdated).toBe(0);

        expect(yield* readState(stubOldVin)).toEqual({
          first_seen_at: DAY_1,
          last_seen_at: DAY_1,
          kept_last_seen_at: null,
          yard_last_seen_at: DAY_2,
          effective_last_seen_at: DAY_2,
        });

        // Day 3: preserve both non-canonical and mixed-case rows -> freeze kept_last_seen_at = DAY_2 before yard advances to DAY_3.
        const day3 = yield* publishWithPreserved(
          [steadyCar],
          DAY_3,
          new Set([stubOldVin, mixedOldVin]),
        );

        expect(day3.keptFrozen).toBe(2);
        expect(day3.markedMissing).toBe(0);

        for (const vin of [stubOldVin, mixedOldVin]) {
          expect(yield* readState(vin)).toEqual({
            first_seen_at: DAY_1,
            last_seen_at: DAY_1,
            kept_last_seen_at: DAY_2,
            yard_last_seen_at: DAY_3,
            effective_last_seen_at: DAY_2,
          });
        }

        // Day 4 (cutover): fresh observation arrives under ~nv1: and canonical uppercase VINs,
        // even with stubOldVin still present in preservedVins.
        const stubNewCar = makeVehicle({
          vin: stubNewVin,
          stockNumber: "STK-KEPT-1",
          year: 2017,
          make: "Chevrolet",
          model: "Malibu",
        });

        const mixedNewCar = makeVehicle({
          vin: mixedNewVin,
          stockNumber: "STK-MIX-1",
          year: 2017,
          make: "Honda",
          model: "Civic",
        });

        const day4 = yield* publishWithPreserved(
          [steadyCar, stubNewCar, mixedNewCar],
          DAY_4,
          new Set([stubOldVin]),
        );

        expect(day4.promoted).toBe(2);
        expect(day4.upserted).toBe(2);
        expect(day4.keptFrozen).toBe(0);
        expect(day4.markedMissing).toBe(0);
        expect(day4.heartbeatSkipped).toBe(1);
        expect(day4.heartbeatUpdated).toBe(0);

        // Old keys are removed and new keys carry first_seen_at = DAY_1 with kept_last_seen_at = NULL.
        expect(yield* readState(stubOldVin)).toBeUndefined();
        expect(yield* readState(mixedOldVin)).toBeUndefined();

        for (const vin of [stubNewVin, mixedNewVin]) {
          expect(yield* readState(vin)).toEqual({
            first_seen_at: DAY_1,
            last_seen_at: DAY_4,
            kept_last_seen_at: null,
            yard_last_seen_at: DAY_4,
            effective_last_seen_at: DAY_4,
          });
        }

        const departures = yield* sql`SELECT vin FROM inventory.vehicle_departure`;
        expect(departures).toEqual([]);

        // Day 5: unchanged rekeyed rows participate in heartbeat skipping cleanly.
        const day5 = yield* publishWithPreserved([steadyCar, stubNewCar, mixedNewCar], DAY_5);
        expect(day5.upserted).toBe(0);
        expect(day5.heartbeatSkipped).toBe(3);
        expect(day5.heartbeatUpdated).toBe(0);

        for (const vin of [stubNewVin, mixedNewVin]) {
          expect(yield* readState(vin)).toEqual({
            first_seen_at: DAY_1,
            last_seen_at: DAY_4,
            kept_last_seen_at: null,
            yard_last_seen_at: DAY_5,
            effective_last_seen_at: DAY_5,
          });
        }

        // Day 6: preserving the rekeyed rows freezes kept_last_seen_at = DAY_5 before yard advances to DAY_6.
        const day6 = yield* publishWithPreserved(
          [steadyCar],
          DAY_6,
          new Set([stubNewVin, mixedNewVin]),
        );

        expect(day6.keptFrozen).toBe(2);

        for (const vin of [stubNewVin, mixedNewVin]) {
          expect(yield* readState(vin)).toEqual({
            first_seen_at: DAY_1,
            last_seen_at: DAY_4,
            kept_last_seen_at: DAY_5,
            yard_last_seen_at: DAY_6,
            effective_last_seen_at: DAY_5,
          });
        }

        // Day 7: re-observing the kept rekeyed rows unchanged clears kept_last_seen_at without skipping.
        const day7 = yield* publishWithPreserved([steadyCar, stubNewCar, mixedNewCar], DAY_7);
        expect(day7.heartbeatUpdated).toBe(2);
        expect(day7.heartbeatSkipped).toBe(1);

        for (const vin of [stubNewVin, mixedNewVin]) {
          expect(yield* readState(vin)).toEqual({
            first_seen_at: DAY_1,
            last_seen_at: DAY_7,
            kept_last_seen_at: null,
            yard_last_seen_at: DAY_7,
            effective_last_seen_at: DAY_7,
          });
        }

        // Paged reconcileCensusYards: verify kept non-canonical clock guard and kept -> rekey clearance.
        const pagedYard: CensusYard = {
          ...YARD,
          code: "yard-kept-paged",
          name: "Pull-N-Save Kept Paged",
        };

        const pagedSynthVin = VehicleKey.format({
          source: pagedYard.source,
          yard: pagedYard.code,
          yardId: "PG-KEPT-1",
          gen: 1,
        });

        if (pagedSynthVin === null) throw new Error("Expected valid paged synthetic key.");

        const pagedSteadyVin = "2T1BURHE0JC900001";
        const pagedStubVin = "PAGED-STUB-1";

        const pagedVehicle = (overrides: Partial<CensusVehicle> & { readonly vin: string }) =>
          makeVehicle({
            locationCode: pagedYard.code,
            locationName: pagedYard.name,
            ...overrides,
          });

        const stageAndReconcile = (
          runId: string,
          day: string,
          claimMs: number,
          vehicles: readonly CensusVehicle[],
          preserved?: ReadonlySet<string>,
        ) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const plan: CensusPlan = {
                source: pagedYard.source,
                day,
                runId,
                closureSha256: "e".repeat(64),
                startedAt: claimMs - 1_000,
                priorAccepted: vehicles.length,
                yards: [{ code: pagedYard.code, disposition: "accepted" }],
                parts: ["e".repeat(64)],
                expected: {
                  raw: vehicles.length,
                  processed: vehicles.length,
                  rejected: 0,
                  unique: vehicles.length,
                },
              };

              yield* sql`INSERT INTO inventory.source_census(source,day,run_id,closure_sha256,plan)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${plan.closureSha256},${JSON.stringify(plan)}::jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_yard(source,day,run_id,code,ordinal,data)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${pagedYard.code},0,${JSON.stringify(pagedYard)}::jsonb)`;

              const rows = vehicles.map((v, idx) => ({ vin: v.vin, position: idx, data: v }));

              yield* sql`INSERT INTO inventory.source_census_vehicle(source,day,run_id,vin,code,ordinal,position,data)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${pagedYard.code},0,r.position,r.data
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_observation(source,day,run_id,vin,code)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${pagedYard.code}
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;

              return yield* reconcileCensusYards(
                plan,
                claimMs,
                preserved ? new Map([[pagedYard.code, preserved]]) : undefined,
              );
            }),
          );

        const pagedSteady = pagedVehicle({
          vin: pagedSteadyVin,
          stockNumber: "PG-STEADY",
          year: 2019,
          make: "Toyota",
          model: "Corolla",
        });

        const pagedStub = pagedVehicle({
          vin: pagedStubVin,
          stockNumber: "PG-KEPT-1",
          year: 2018,
          make: "Ford",
          model: "Escape",
        });

        const pagedRekeyed = pagedVehicle({
          vin: pagedSynthVin,
          stockNumber: "PG-KEPT-1",
          year: 2018,
          make: "Ford",
          model: "Escape",
        });

        yield* stageAndReconcile("run-kept-1", "2026-12-01", DAY_1, [pagedSteady, pagedStub]);
        yield* stageAndReconcile(
          "run-kept-2",
          "2026-12-02",
          DAY_2,
          [pagedSteady],
          new Set([pagedStubVin]),
        );

        expect(yield* readState(pagedStubVin)).toEqual({
          first_seen_at: DAY_1,
          last_seen_at: DAY_1,
          kept_last_seen_at: DAY_1,
          yard_last_seen_at: DAY_2,
          effective_last_seen_at: DAY_1,
        });

        // Stale timestamp between kept_last_seen_at (DAY_1) and yard.last_seen_at (DAY_2) must fail
        // with SourceCensusConflict from planYardPromotions rather than slipping past the guard.
        const staleOutcome = yield* Effect.result(
          stageAndReconcile("run-kept-stale", "2026-12-01", DAY_1 + 1_000, [
            pagedSteady,
            pagedRekeyed,
          ]),
        );

        expect(Result.isFailure(staleOutcome)).toBe(true);

        if (Result.isFailure(staleOutcome))
          expect(staleOutcome.failure._tag).toBe("SourceCensusConflict");

        // Day 3: fresh paged rekey clears kept_last_seen_at and advances yard.last_seen_at to DAY_3.
        yield* stageAndReconcile("run-kept-3", "2026-12-03", DAY_3, [pagedSteady, pagedRekeyed]);

        expect(yield* readState(pagedStubVin)).toBeUndefined();
        expect(yield* readState(pagedSynthVin)).toEqual({
          first_seen_at: DAY_1,
          last_seen_at: DAY_3,
          kept_last_seen_at: null,
          yard_last_seen_at: DAY_3,
          effective_last_seen_at: DAY_3,
        });
      }),
    );
  });
});
