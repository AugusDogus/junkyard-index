import { createYardPoints } from "@junkyard-index/search/yard-point";
import { PgliteClient } from "@effect/sql-pglite";
import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createVehicleMatch } from "@junkyard-index/search/vehicle-match";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { eligibleKeptVinsByYard } from "./baseline.ts";
import { planYardChanges } from "./changes.ts";
import type { CensusPlan, CensusVehicle, CensusYard } from "./contracts.ts";
import { advanceYardLastSeenAt, reconcileYardInventory } from "./reconcile-yard.ts";
import { reconcileCensusYards } from "./yard-pages.ts";

const DAY_MS = 86_400_000;
const DAY_1 = Date.parse("2026-12-01T12:00:00Z");
const sec = (ms: number) => Math.floor(ms / 1000);

const YARD: CensusYard = {
  source: "calton",
  code: "yard-1",
  name: "Calton Auto",
  operator: "Calton",
  address: "100 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  lat: 30.26,
  lng: -97.74,
  websiteUrl: "https://calton.example",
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
    year: 2018,
    make: "Toyota",
    model: "4 RUNNER",
    color: "Silver",
    stockNumber: "STK00001",
    imageUrl: null,
    availableDate: "2026-12-01",
    locationCode: YARD.code,
    locationName: YARD.name,
    locationCity: YARD.city,
    state: "Texas",
    stateAbbr: "TX",
    lat: 30.26,
    lng: -97.74,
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
  yield* createSearch;
  yield* createYardPoints;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* addPackedSearchCards;
  yield* createVehicleMatch;
  yield* createCrawlerPublication;
  yield* createVehicleObservation;
  yield* createSourceCensus;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES(true, repeat('0', 64), 12, 0, 0, 0)`;
  // Mark yard baselined so every genuine new vehicle gets first_sighting='arrival' (alert_eligible=true).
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

function runDb<A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) {
  return Effect.runPromise(effect.pipe(Effect.provide(PgliteClient.layer({}))));
}

describe("no-VIN reconcile lifecycle", () => {
  test("scenario 1: whole-yard model-cleanup spelling change updates g1 in place with 0 new cars, 0 departures, and 0 arrival alerts", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const day1Cars = Array.from({ length: 20 }, (_, i) => {
          const stock = `STK${String(i + 1).padStart(5, "0")}`;

          return makeVehicle({
            vin: syntheticKey(stock, 1),
            stockNumber: stock,
            year: 2010 + (i % 10),
            make: "Toyota",
            model: "4 RUNNER",
          });
        });

        yield* publishYard(day1Cars, DAY_1);

        // Day 2: our model normalizer changes "4 RUNNER" -> "4Runner" across the entire yard.
        const day2Cars = day1Cars.map((c) => ({ ...c, model: "4Runner" }));
        const res = yield* publishYard(day2Cars, DAY_1 + DAY_MS);

        expect(res.upserted).toBe(20);
        expect(res.markedMissing).toBe(0);
        expect(res.deleted).toBe(0);

        const rows = yield* sql<{
          vin: string;
          model: string;
          first_seen_at: number;
          missing_since_at: number | null;
        }>`SELECT vin, model, first_seen_at::float8 AS first_seen_at, missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle ORDER BY vin`;

        expect(rows).toHaveLength(20);

        for (const row of rows) {
          expect(row.vin.endsWith(":g1")).toBe(true);
          expect(row.model).toBe("4Runner");
          expect(row.first_seen_at).toBe(DAY_1);
          expect(row.missing_since_at).toBeNull();
        }

        const [deps] = yield* sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM inventory.vehicle_departure`;

        expect(deps?.n).toBe(0);

        const [alerts] = yield* sql<{ n: number }>`
          SELECT count(*)::int AS n FROM search.vehicle
          WHERE alert_eligible AND first_seen > ${sec(DAY_1)}`;

        expect(alerts?.n).toBe(0);
      }),
    );
  });

  test("scenario 2: yard fixes a model typo on one car (CAMERY -> CAMRY) in place with 0 alerts and unchanged g1/first_seen_at", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const key = syntheticKey("F31456", 1);

        const car = makeVehicle({
          vin: key,
          stockNumber: "f31456",
          year: 2015,
          make: "Toyota",
          model: "CAMERY",
        });

        yield* publishYard([car], DAY_1);

        // Day 2: yard fixes typo "CAMERY" -> "CAMRY".
        const res = yield* publishYard([{ ...car, model: "CAMRY" }], DAY_1 + DAY_MS);

        expect(res.upserted).toBe(1);
        expect(res.markedMissing).toBe(0);
        expect(res.deleted).toBe(0);

        const rows = yield* sql<{ vin: string; model: string; first_seen_at: number }>`
          SELECT vin, model, first_seen_at::float8 AS first_seen_at FROM inventory.vehicle`;

        expect(rows).toEqual([{ vin: key, model: "CAMRY", first_seen_at: DAY_1 }]);

        const [deps] = yield* sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM inventory.vehicle_departure`;

        expect(deps?.n).toBe(0);

        const [alerts] = yield* sql<{ n: number }>`
          SELECT count(*)::int AS n FROM search.vehicle
          WHERE alert_eligible AND first_seen > ${sec(DAY_1)}`;

        expect(alerts?.n).toBe(0);
      }),
    );
  });

  test("scenario 3: ID reused by different car (active next-run, 30+ days departed, and same YMM with forward available_date) mints g2 with fresh first_seen_at and arrival alert, while same-date return within 30d reuses g1", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const anchor = makeVehicle({
          vin: syntheticKey("ANCHOR", 1),
          stockNumber: "ANCHOR",
          year: 2019,
          make: "Subaru",
          model: "Outback",
        });

        const keyG1 = syntheticKey("F31456", 1);
        const keyG2 = syntheticKey("F31456", 2);

        // 3a: Active next-run reuse by a different year/make.
        const ford = makeVehicle({
          vin: keyG1,
          stockNumber: "F31456",
          year: 2013,
          make: "Ford",
          model: "C-Max",
          availableDate: "2026-12-01",
        });

        yield* publishYard([anchor, ford], DAY_1);

        const civic = makeVehicle({
          vin: keyG1,
          stockNumber: "F31456",
          year: 2011,
          make: "Honda",
          model: "Civic",
          availableDate: "2026-12-02",
        });

        const day2 = DAY_1 + DAY_MS;
        yield* publishYard([anchor, civic], day2);

        const activeG2 = yield* sql<{
          vin: string;
          first_seen_at: number;
          missing_since_at: number | null;
        }>`
          SELECT vin, first_seen_at::float8 AS first_seen_at, missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle WHERE vin IN (${keyG1}, ${keyG2}) ORDER BY vin`;

        expect(activeG2).toEqual([
          { vin: keyG1, first_seen_at: DAY_1, missing_since_at: day2 },
          { vin: keyG2, first_seen_at: day2, missing_since_at: null },
        ]);

        const [newAlerts3a] = yield* sql<{ n: number }>`
          SELECT count(*)::int AS n FROM search.vehicle
          WHERE vin = ${keyG2} AND alert_eligible AND first_seen = ${sec(day2)}`;

        expect(newAlerts3a?.n).toBe(1);

        // Next run (Day 3): engine still emits :g1 for F31456 (2011 Honda Civic); reconcile reuses g2 cleanly.
        const day3 = DAY_1 + 2 * DAY_MS;
        const res3 = yield* publishYard([anchor, civic], day3);
        expect(res3.upserted).toBe(0);

        const [stillG2] = yield* sql<{
          vin: string;
          first_seen_at: number;
          last_seen_at: number;
          effective_last_seen_at: number;
        }>`
          SELECT v.vin, v.first_seen_at::float8 AS first_seen_at, v.last_seen_at::float8 AS last_seen_at,
            (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at
          FROM inventory.vehicle v
          JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
          WHERE v.vin = ${keyG2}`;

        expect(stillG2).toEqual({
          vin: keyG2,
          first_seen_at: day2,
          last_seen_at: day2,
          effective_last_seen_at: day3,
        });

        // 3b: Departed 30+ days, then reused -> mints g2 (never resurrects g1).
        const oldIdG1 = syntheticKey("OLD35D", 1);
        const oldIdG2 = syntheticKey("OLD35D", 2);

        const oldCar = makeVehicle({
          vin: oldIdG1,
          stockNumber: "OLD35D",
          year: 2014,
          make: "Nissan",
          model: "Altima",
          availableDate: "2026-12-01",
        });

        yield* publishYard([anchor, oldCar], day3);
        // Absent on day 4 -> missing + departure; absent on day 8 -> deleted from inventory.vehicle.
        yield* publishYard([anchor], day3 + DAY_MS);
        yield* publishYard([anchor], day3 + 5 * DAY_MS);

        const day40 = day3 + 35 * DAY_MS;
        yield* publishYard([anchor, { ...oldCar, availableDate: "2026-12-01" }], day40);

        const after35d = yield* sql<{ vin: string; first_seen_at: number }>`
          SELECT vin, first_seen_at::float8 AS first_seen_at FROM inventory.vehicle
          WHERE vin IN (${oldIdG1}, ${oldIdG2})`;

        expect(after35d).toEqual([{ vin: oldIdG2, first_seen_at: day40 }]);

        // 3c: Same YMM returning within 30 days: unchanged available_date reuses g1; forward available_date mints g2.
        const retSameG1 = syntheticKey("RET-SAME", 1);
        const retFwdG1 = syntheticKey("RET-FWD", 1);
        const retFwdG2 = syntheticKey("RET-FWD", 2);

        const sameCar = makeVehicle({
          vin: retSameG1,
          stockNumber: "RET-SAME",
          year: 2016,
          make: "Mazda",
          model: "3",
          availableDate: "2027-01-01",
        });

        const fwdCar = makeVehicle({
          vin: retFwdG1,
          stockNumber: "RET-FWD",
          year: 2016,
          make: "Mazda",
          model: "6",
          availableDate: "2027-01-01",
        });

        const t0 = day40 + DAY_MS;
        yield* publishYard([anchor, sameCar, fwdCar], t0);
        // Depart and delete after 3-day grace.
        yield* publishYard([anchor], t0 + DAY_MS);
        yield* publishYard([anchor], t0 + 5 * DAY_MS);

        // Return 10 days later (within 30-day window): sameCar keeps availableDate, fwdCar moves availableDate forward.
        const tReturn = t0 + 10 * DAY_MS;

        yield* publishYard([anchor, sameCar, { ...fwdCar, availableDate: "2027-01-12" }], tReturn);

        const returnedRows = yield* sql<{ vin: string; first_seen_at: number }>`
          SELECT vin, first_seen_at::float8 AS first_seen_at FROM inventory.vehicle
          WHERE vin IN (${retSameG1}, ${retFwdG1}, ${retFwdG2}) ORDER BY vin`;

        expect(returnedRows).toEqual([
          { vin: retFwdG2, first_seen_at: tReturn },
          { vin: retSameG1, first_seen_at: t0 },
        ]);

        const [fwdAlert] = yield* sql<{ n: number }>`
          SELECT count(*)::int AS n FROM search.vehicle
          WHERE vin = ${retFwdG2} AND alert_eligible AND first_seen = ${sec(tReturn)}`;

        expect(fwdAlert?.n).toBe(1);

        const [sameAlert] = yield* sql<{ n: number }>`
          SELECT count(*)::int AS n FROM search.vehicle
          WHERE vin = ${retSameG1} AND alert_eligible AND first_seen > ${sec(t0)}`;

        expect(sameAlert?.n).toBe(0);
      }),
    );
  });

  test("scenario 6: VIN appearing later atomically promotes ~nv1: row preserving first_seen_at, moving vehicle_observation, cascading search tables, with 0 departures, 0 duplicates, and 0 false alerts", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const synthKey = syntheticKey("F31456", 1);
        const realVin = "1HGCM82633A004352";

        const noVinCar = makeVehicle({
          vin: synthKey,
          stockNumber: "f31456",
          year: 2018,
          make: "Honda",
          model: "Civic",
          availableDate: null,
        });

        yield* publishYard([noVinCar], DAY_1);

        // Attach a vehicle_observation row to the synthetic key so we verify atomic transfer.
        const obsAt = DAY_1 + 1_000;
        yield* sql`INSERT INTO inventory.vehicle_observation(vin, observed_at) VALUES (${synthKey}, ${obsAt})`;

        const [beforePromo] = yield* sql<{
          first_seen_at: number;
          first_sighting: string;
          observed_arrival_at: number | null;
        }>`SELECT first_seen_at::float8 AS first_seen_at, first_sighting, observed_arrival_at::float8 AS observed_arrival_at
          FROM inventory.vehicle WHERE vin = ${synthKey}`;

        expect(beforePromo).toEqual({
          first_seen_at: DAY_1,
          first_sighting: "arrival",
          observed_arrival_at: DAY_1,
        });

        // Day 2: yard feed now publishes the real VIN for the same stock number + year + canonical make.
        const day2 = DAY_1 + DAY_MS;

        const promotedRes = yield* publishYard(
          [
            makeVehicle({
              vin: realVin,
              stockNumber: "F31456",
              year: 2018,
              make: "HONDA",
              model: "Civic EX",
              availableDate: "2026-12-02",
            }),
          ],
          day2,
        );

        expect(promotedRes.promoted).toBe(1);
        expect(promotedRes.markedMissing).toBe(0);
        expect(promotedRes.deleted).toBe(0);

        // Only the real VIN exists in inventory.vehicle, carrying original history verbatim.
        const invRows = yield* sql<{
          vin: string;
          first_seen_at: number;
          first_sighting: string;
          observed_arrival_at: number | null;
          last_seen_at: number;
        }>`SELECT vin, first_seen_at::float8 AS first_seen_at, first_sighting,
          observed_arrival_at::float8 AS observed_arrival_at, last_seen_at::float8 AS last_seen_at
          FROM inventory.vehicle`;

        expect(invRows).toEqual([
          {
            vin: realVin,
            first_seen_at: DAY_1,
            first_sighting: "arrival",
            observed_arrival_at: DAY_1,
            last_seen_at: day2,
          },
        ]);

        // vehicle_observation moved atomically to the real VIN.
        const obsRows = yield* sql<{ vin: string; observed_at: number }>`
          SELECT vin, observed_at::float8 AS observed_at FROM inventory.vehicle_observation`;

        expect(obsRows).toEqual([{ vin: realVin, observed_at: obsAt }]);

        // Promotion records the retired synthetic key in vehicle_departure to preserve generation history,
        // with 0 departures for the promoted real VIN.
        const deps = yield* sql<{ vin: string; departed_at: number }>`
          SELECT vin, departed_at::float8 AS departed_at FROM inventory.vehicle_departure`;

        expect(deps).toEqual([{ vin: synthKey, departed_at: day2 }]);

        // search.vehicle and search.vehicle_match contain ONLY the real VIN, no ~nv1: row, 0 false alerts.
        const searchRows = yield* sql<{ vin: string; first_seen: number }>`
          SELECT vin, first_seen::float8 AS first_seen FROM search.vehicle`;

        expect(searchRows).toEqual([{ vin: realVin, first_seen: sec(DAY_1) }]);

        const matchRows = yield* sql<{ vin: string }>`SELECT vin FROM search.vehicle_match`;
        expect(matchRows).toEqual([{ vin: realVin }]);

        const [falseAlerts] = yield* sql<{ n: number }>`
          SELECT count(*)::int AS n FROM search.vehicle
          WHERE alert_eligible AND first_seen > ${sec(DAY_1)}`;

        expect(falseAlerts?.n).toBe(0);

        // Negative guard: real VIN with same stock number but DIFFERENT year/make does NOT promote.
        const otherKey = syntheticKey("DIFF-9", 1);
        const day3 = DAY_1 + 2 * DAY_MS;

        yield* publishYard(
          [
            makeVehicle({
              vin: realVin,
              stockNumber: "F31456",
              year: 2018,
              make: "Honda",
              model: "Civic EX",
            }),
            makeVehicle({
              vin: otherKey,
              stockNumber: "DIFF-9",
              year: 2012,
              make: "Ford",
              model: "Focus",
            }),
          ],
          day3,
        );

        const mismatchVin = "2T1BURHE0JC000001";
        const day4 = DAY_1 + 3 * DAY_MS;

        const mismatchRes = yield* publishYard(
          [
            makeVehicle({
              vin: realVin,
              stockNumber: "F31456",
              year: 2018,
              make: "Honda",
              model: "Civic EX",
            }),
            makeVehicle({
              vin: mismatchVin,
              stockNumber: "DIFF-9",
              year: 2018,
              make: "Toyota",
              model: "Corolla",
            }),
          ],
          day4,
        );

        expect(mismatchRes.promoted).toBe(0);
        expect(mismatchRes.markedMissing).toBe(1);

        const [mismatchRow] = yield* sql<{ first_seen_at: number }>`
          SELECT first_seen_at::float8 AS first_seen_at FROM inventory.vehicle WHERE vin = ${mismatchVin}`;

        expect(mismatchRow?.first_seen_at).toBe(day4);
      }),
    );
  });

  test("paged reconciliation across a page boundary between g1 and g2 plans each family exactly once (same-car heartbeat, generation bump to g3, both g1+g2 departed, and cross-page VIN promotion)", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const keyG1 = syntheticKey("SPLIT-1", 1);
        const keyG2 = syntheticKey("SPLIT-1", 2);
        const keyG3 = syntheticKey("SPLIT-1", 3);

        // Seed SPLIT-1 at g2 active (by replacing g1 Ford with g2 Honda on Day 2, then aging out g1).
        const ford = makeVehicle({
          vin: keyG1,
          stockNumber: "SPLIT-1",
          year: 2013,
          make: "Ford",
          model: "Focus",
          availableDate: "2026-12-01",
        });

        const civic = makeVehicle({
          vin: keyG1,
          stockNumber: "SPLIT-1",
          year: 2016,
          make: "Honda",
          model: "Civic",
          availableDate: "2026-12-02",
        });

        const day2 = DAY_1 + DAY_MS;
        const day6 = DAY_1 + 5 * DAY_MS;
        yield* publishYard([ford], DAY_1);
        yield* publishYard([civic], day2);
        // Age out g1 (>3d missing) while keeping g2 active.
        yield* publishYard([civic], day6);

        const activeOnlyG2 = yield* sql<{ vin: string }>`
          SELECT vin FROM inventory.vehicle WHERE vin LIKE '%SPLIT-1%'`;

        expect(activeOnlyG2).toEqual([{ vin: keyG2 }]);

        // Case A: Explicit page boundary between incoming g1 (Page 1) and stored active g2 (Page 2).
        // Same car -> Page 1 loads whole family and heartbeats g2; Page 2 skips g2 (0 re-created g1, 0 missing g2).
        const day7 = DAY_1 + 6 * DAY_MS;

        yield* sql.withTransaction(
          Effect.gen(function* () {
            const plannedFamilies = new Set<string>();

            const p1 = yield* reconcileYardInventory(
              { yards: [YARD], vehicles: [civic], observedVins: [keyG1] },
              day7,
              { source: YARD.source, code: YARD.code, keepsOwner: () => false },
              {
                vins: [keyG1],
                baselined: true,
                reprojectYard: false,
                yardHasSynthetic: true,
                plannedFamilies,
              },
            );

            const p2 = yield* reconcileYardInventory(
              { yards: [YARD], vehicles: [], observedVins: [] },
              day7,
              { source: YARD.source, code: YARD.code, keepsOwner: () => false },
              {
                vins: [keyG2],
                baselined: true,
                reprojectYard: false,
                yardHasSynthetic: true,
                plannedFamilies,
              },
            );

            expect(p1.upserted).toBe(0);
            expect(p1.markedMissing).toBe(0);
            expect(p2.upserted).toBe(0);
            expect(p2.markedMissing).toBe(0);
            yield* advanceYardLastSeenAt({ source: YARD.source, code: YARD.code }, day7);
          }),
        );

        const afterSameCarSplit = yield* sql<{
          vin: string;
          first_seen_at: number;
          last_seen_at: number;
          effective_last_seen_at: number;
          missing_since_at: number | null;
        }>`SELECT v.vin, v.first_seen_at::float8 AS first_seen_at, v.last_seen_at::float8 AS last_seen_at,
          (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at,
          v.missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle v
          JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
          WHERE v.vin LIKE '%SPLIT-1%'`;

        expect(afterSameCarSplit).toEqual([
          {
            vin: keyG2,
            first_seen_at: day2,
            last_seen_at: day2,
            effective_last_seen_at: day7,
            missing_since_at: null,
          },
        ]);

        // Case B: Explicit page boundary where incoming g1 on Page 1 is a DIFFERENT car (2019 Toyota Corolla),
        // while stored active g2 lands on Page 2 -> mints g3 and marks g2 missing EXACTLY ONCE (missing_run_count=1).
        const day8 = DAY_1 + 7 * DAY_MS;

        const corolla = makeVehicle({
          vin: keyG1,
          stockNumber: "SPLIT-1",
          year: 2019,
          make: "Toyota",
          model: "Corolla",
          availableDate: "2026-12-08",
        });

        yield* sql.withTransaction(
          Effect.gen(function* () {
            const plannedFamilies = new Set<string>();

            const p1 = yield* reconcileYardInventory(
              { yards: [YARD], vehicles: [corolla], observedVins: [keyG1] },
              day8,
              { source: YARD.source, code: YARD.code, keepsOwner: () => false },
              {
                vins: [keyG1],
                baselined: true,
                reprojectYard: false,
                yardHasSynthetic: true,
                plannedFamilies,
              },
            );

            const p2 = yield* reconcileYardInventory(
              { yards: [YARD], vehicles: [], observedVins: [] },
              day8,
              { source: YARD.source, code: YARD.code, keepsOwner: () => false },
              {
                vins: [keyG2],
                baselined: true,
                reprojectYard: false,
                yardHasSynthetic: true,
                plannedFamilies,
              },
            );

            expect(p1.upserted).toBe(1);
            expect(p1.markedMissing).toBe(1);
            expect(p2.upserted).toBe(0);
            expect(p2.markedMissing).toBe(0);
          }),
        );

        const afterBumpSplit = yield* sql<{
          vin: string;
          first_seen_at: number;
          missing_run_count: number | null;
        }>`SELECT vin, first_seen_at::float8 AS first_seen_at, missing_run_count
          FROM inventory.vehicle WHERE vin LIKE '%SPLIT-1%' ORDER BY vin`;

        expect(afterBumpSplit).toEqual([
          { vin: keyG2, first_seen_at: day2, missing_run_count: 1 },
          { vin: keyG3, first_seen_at: day8, missing_run_count: 0 },
        ]);

        // Case C: Both g1 AND g2 as departures (neither in inventory.vehicle); paged incoming g1 resolves
        // against highest departed generation (g2), reusing g2 within 30d or minting g3 on forward date/new car.
        const depG1 = syntheticKey("BOTH-DEP", 1);
        const depG2 = syntheticKey("BOTH-DEP", 2);
        const depG3 = syntheticKey("BOTH-DEP", 3);

        yield* sql`INSERT INTO inventory.vehicle_departure(vin,source,location_code,year,make,model,available_date,first_seen_at,first_sighting,departed_at,recorded_at)
          VALUES
            (${depG1}, ${YARD.source}, ${YARD.code}, 2012, 'Ford', 'Escape', '2026-11-01', ${DAY_1 - 30 * DAY_MS}, 'arrival', ${DAY_1 - 20 * DAY_MS}, ${DAY_1 - 20 * DAY_MS}),
            (${depG2}, ${YARD.source}, ${YARD.code}, 2017, 'Mazda', '3', '2026-12-01', ${day2}, 'arrival', ${day6}, ${day6})`;

        const day9 = DAY_1 + 8 * DAY_MS;

        // C1: Returning within 30d matching g2 (2017 Mazda 3, same available_date) -> reuses g2!
        const mazdaReturn = makeVehicle({
          vin: depG1,
          stockNumber: "BOTH-DEP",
          year: 2017,
          make: "Mazda",
          model: "3",
          availableDate: "2026-12-01",
        });

        yield* sql.withTransaction(
          reconcileYardInventory(
            { yards: [YARD], vehicles: [mazdaReturn], observedVins: [depG1] },
            day9,
            { source: YARD.source, code: YARD.code, keepsOwner: () => false },
            { vins: [depG1], baselined: true, reprojectYard: false, yardHasSynthetic: true },
          ),
        );

        const reusedG2 = yield* sql<{ vin: string; first_seen_at: number }>`
          SELECT vin, first_seen_at::float8 AS first_seen_at FROM inventory.vehicle WHERE vin LIKE '%BOTH-DEP%'`;

        expect(reusedG2).toEqual([{ vin: depG2, first_seen_at: day2 }]);

        // C2: Depart g2 again and return with forward available_date (while both g1 and g2 are departed) -> mints g3!
        yield* sql`DELETE FROM inventory.vehicle WHERE vin = ${depG2}`;
        yield* sql`INSERT INTO inventory.vehicle_departure(vin,source,location_code,year,make,model,available_date,first_seen_at,first_sighting,departed_at,recorded_at)
          VALUES (${depG2}, ${YARD.source}, ${YARD.code}, 2017, 'Mazda', '3', '2026-12-01', ${day2}, 'arrival', ${day9}, ${day9})
          ON CONFLICT DO NOTHING`;

        const day10 = DAY_1 + 9 * DAY_MS;

        yield* sql.withTransaction(
          reconcileYardInventory(
            {
              yards: [YARD],
              vehicles: [{ ...mazdaReturn, availableDate: "2026-12-10" }],
              observedVins: [depG1],
            },
            day10,
            { source: YARD.source, code: YARD.code, keepsOwner: () => false },
            { vins: [depG1], baselined: true, reprojectYard: false, yardHasSynthetic: true },
          ),
        );

        const mintedG3 = yield* sql<{ vin: string; first_seen_at: number }>`
          SELECT vin, first_seen_at::float8 AS first_seen_at FROM inventory.vehicle WHERE vin LIKE '%BOTH-DEP%'`;

        expect(mintedG3).toEqual([{ vin: depG3, first_seen_at: day10 }]);

        // Case D: Cross-page atomic VIN promotion via reconcileCensusYards (Page 1 has real VIN + stockNumber, Page 2 has stored ~nv1: g3).
        const realPromoVin = "JM1BN1U75H1000001";
        const day11 = DAY_1 + 10 * DAY_MS;

        yield* sql.withTransaction(
          Effect.gen(function* () {
            const plan: CensusPlan = {
              source: YARD.source,
              day: "2026-12-11",
              runId: "run-case-d",
              closureSha256: "a".repeat(64),
              startedAt: day11 - 1_000,
              priorAccepted: 1,
              yards: [{ code: YARD.code, disposition: "accepted" }],
              parts: ["a".repeat(64)],
              expected: { raw: 1, processed: 1, rejected: 0, unique: 1 },
            };

            const promoVehicle = { ...mazdaReturn, vin: realPromoVin, availableDate: "2026-12-10" };
            yield* sql`INSERT INTO inventory.source_census(source,day,run_id,closure_sha256,plan)
              VALUES(${plan.source},${plan.day}::date,${plan.runId},${"a".repeat(64)},${JSON.stringify(plan)}::jsonb)`;
            yield* sql`INSERT INTO inventory.source_census_yard(source,day,run_id,code,ordinal,data)
              VALUES(${plan.source},${plan.day}::date,${plan.runId},${YARD.code},0,${JSON.stringify(YARD)}::jsonb)`;
            yield* sql`INSERT INTO inventory.source_census_vehicle(source,day,run_id,vin,code,ordinal,position,data)
              VALUES(${plan.source},${plan.day}::date,${plan.runId},${realPromoVin},${YARD.code},0,0,${JSON.stringify(promoVehicle)}::jsonb)`;
            yield* sql`INSERT INTO inventory.source_census_observation(source,day,run_id,vin,code)
              VALUES(${plan.source},${plan.day}::date,${plan.runId},${realPromoVin},${YARD.code})`;
            yield* reconcileCensusYards(plan, day11);
          }),
        );

        const afterCrossPagePromo = yield* sql<{ vin: string; first_seen_at: number }>`
          SELECT vin, first_seen_at::float8 AS first_seen_at FROM inventory.vehicle
          WHERE vin IN (${depG3}, ${realPromoVin})`;

        expect(afterCrossPagePromo).toEqual([{ vin: realPromoVin, first_seen_at: day10 }]);
      }),
    );
  });

  test("decoded make mismatch (Dodge -> RAM) promotes cleanly, preserves first_seen_at and alert_eligible=false, and rejects observed-only synthetic keys", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        // Clear baseline for Day 1 so the synthetic row is recorded as yard_backfill (alert_eligible=false).
        yield* sql`DELETE FROM inventory.yard_arrival_baseline WHERE source=${YARD.source} AND location_code=${YARD.code}`;

        const synthKey = syntheticKey("RAM-1500", 1);
        const realVin = "1C6RR7LT0JS000001";

        yield* sql`INSERT INTO inventory.vin_decode_cache(pattern, data, updated_at)
          VALUES('v2:1C6RR7LTJS:2018', ${JSON.stringify({ make: "RAM", model: "1500", year: 2018, trim: "Big Horn" })}::jsonb, ${DAY_1})`;

        yield* publishYard(
          [
            makeVehicle({
              vin: synthKey,
              stockNumber: "RAM-1500",
              year: 2018,
              make: "Dodge",
              model: "1500",
            }),
          ],
          DAY_1,
        );

        // Day 2 (now baselined): real VIN arrives with raw make "Dodge" which decodes to "RAM".
        const day2 = DAY_1 + DAY_MS;

        const promoRes = yield* publishYard(
          [
            makeVehicle({
              vin: realVin,
              stockNumber: "ram-1500",
              year: 2018,
              make: "Dodge",
              model: "1500",
            }),
          ],
          day2,
        );

        expect(promoRes.promoted).toBe(1);
        expect(promoRes.markedMissing).toBe(0);

        const [inv] = yield* sql<{
          vin: string;
          make: string;
          first_seen_at: number;
          first_sighting: string;
        }>`SELECT vin, make, first_seen_at::float8 AS first_seen_at, first_sighting FROM inventory.vehicle`;

        expect(inv).toEqual({
          vin: realVin,
          make: "RAM",
          first_seen_at: DAY_1,
          first_sighting: "yard_backfill",
        });

        const [searchRow] = yield* sql<{ vin: string; alert_eligible: boolean }>`
          SELECT vin, alert_eligible FROM search.vehicle WHERE vin = ${realVin}`;

        expect(searchRow).toEqual({ vin: realVin, alert_eligible: false });

        // Observed-only synthetic key is rejected cleanly by both planYardChanges and reconcileYardInventory.
        expect(() =>
          planYardChanges(
            { yards: [YARD], vehicles: [], observedVins: [synthKey] },
            day2,
            {
              existing: [],
              recentDepartures: [],
              decodes: new Map(),
              indexVersion: 12,
              baselined: true,
            },
            { source: YARD.source, code: YARD.code, keepsOwner: () => false },
          ),
        ).toThrow(/Observed-only synthetic key/u);

        const rejected = yield* Effect.isFailure(
          sql.withTransaction(
            reconcileYardInventory(
              { yards: [YARD], vehicles: [], observedVins: [synthKey] },
              day2,
              { source: YARD.source, code: YARD.code, keepsOwner: () => false },
              { vins: [synthKey], baselined: true, reprojectYard: false, yardHasSynthetic: true },
            ),
          ),
        );

        expect(rejected).toBe(true);
      }),
    );
  });

  test("eligibleKeptVinsByYard normalizes g1 vs g2+ synthetic keys when excluding observed cars", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;

        const key1G1 = syntheticKey("KEEP-1", 1);
        const key1G2 = syntheticKey("KEEP-1", 2);
        const key2G1 = syntheticKey("KEEP-2", 1);
        const key2G2 = syntheticKey("KEEP-2", 2);

        // Bump both KEEP-1 and KEEP-2 to g2 active.
        yield* publishYard(
          [
            makeVehicle({
              vin: key1G1,
              stockNumber: "KEEP-1",
              year: 2012,
              make: "Ford",
              model: "Focus",
            }),
            makeVehicle({
              vin: key2G1,
              stockNumber: "KEEP-2",
              year: 2012,
              make: "Ford",
              model: "Focus",
            }),
          ],
          DAY_1,
        );

        const day2 = DAY_1 + DAY_MS;

        yield* publishYard(
          [
            makeVehicle({
              vin: key1G1,
              stockNumber: "KEEP-1",
              year: 2018,
              make: "Honda",
              model: "Civic",
            }),
            makeVehicle({
              vin: key2G1,
              stockNumber: "KEEP-2",
              year: 2018,
              make: "Honda",
              model: "Civic",
            }),
          ],
          day2,
        );

        // KEEP-1 was observed as g1 in this run; KEEP-2 was not observed.
        const eligible = yield* eligibleKeptVinsByYard(
          YARD.source,
          [
            {
              code: YARD.code,
              vehicles: [
                { vin: key1G2, reason: "stale" },
                { vin: key2G2, reason: "unread" },
              ],
            },
          ],
          day2 + DAY_MS,
          new Set([key1G1]),
        );

        expect([...(eligible.get(YARD.code) ?? [])]).toEqual([key2G2]);
      }),
    );
  });

  test("reconcileCensusYards across 2,001 rows (2 pages) matches unpaged semantics for still-listed synthetic rows, two competing real VINs, and g2 3-night lifecycle", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const stageAndReconcile = (
          runId: string,
          day: string,
          claimMs: number,
          vehicles: readonly CensusVehicle[],
          preserved?: ReadonlyMap<string, ReadonlySet<string>>,
        ) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const plan: CensusPlan = {
                source: YARD.source,
                day,
                runId,
                closureSha256: "b".repeat(64),
                startedAt: claimMs - 1_000,
                priorAccepted: vehicles.length,
                yards: [{ code: YARD.code, disposition: "accepted" }],
                parts: ["b".repeat(64)],
                expected: {
                  raw: vehicles.length,
                  processed: vehicles.length,
                  rejected: 0,
                  unique: vehicles.length,
                },
              };

              yield* sql`INSERT INTO inventory.source_census(source,day,run_id,closure_sha256,plan)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${"b".repeat(64)},${JSON.stringify(plan)}::jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_yard(source,day,run_id,code,ordinal,data)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${YARD.code},0,${JSON.stringify(YARD)}::jsonb)`;

              const rows = vehicles.map((v, idx) => ({
                vin: v.vin,
                position: idx,
                data: v,
              }));

              yield* sql`INSERT INTO inventory.source_census_vehicle(source,day,run_id,vin,code,ordinal,position,data)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${YARD.code},0,r.position,r.data
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_observation(source,day,run_id,vin,code)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${YARD.code}
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;

              return yield* reconcileCensusYards(plan, claimMs, preserved);
            }),
          );

        // Build 1,999 filler real VINs (1AA... through 1AA...1999) so page 1 fills up to 2,000
        // and real VIN 9ZZ... + all ~nv1: synthetic keys land on page 2.
        const fillers = Array.from({ length: 1_999 }, (_, i) => {
          const vin = `1AA00000000${String(i + 1).padStart(6, "0")}`;

          return makeVehicle({
            vin,
            stockNumber: `FIL-${i + 1}`,
            year: 2015,
            make: "Ford",
            model: "Focus",
          });
        });

        const stillListedSynth = syntheticKey("STILL-1", 1);
        const competeSynth = syntheticKey("COMP-1", 1);
        const lifeSynthG1 = syntheticKey("LIFE-1", 1);
        const lifeSynthG2 = syntheticKey("LIFE-1", 2);

        const day1Cars = [
          ...fillers,
          makeVehicle({
            vin: stillListedSynth,
            stockNumber: "STILL-1",
            year: 2018,
            make: "Honda",
            model: "Civic",
          }),
          makeVehicle({
            vin: competeSynth,
            stockNumber: "COMP-1",
            year: 2017,
            make: "Toyota",
            model: "Camry",
          }),
          makeVehicle({
            vin: lifeSynthG1,
            stockNumber: "LIFE-1",
            year: 2013,
            make: "Ford",
            model: "Escape",
            availableDate: "2026-12-01",
          }),
        ];

        yield* stageAndReconcile("run-mp-1", "2026-12-01", DAY_1, day1Cars);

        // Day 2 across >2,000 rows (2 pages):
        // (a) Real VIN 0AA... (Page 1) shares stock STILL-1 with still-listed synthetic STILL-1 (Page 2) -> NO promotion, both stay.
        // (b) Two real VINs: 0BB... (Page 1) and 9ZZ... (Page 2) both share stock COMP-1 matching unlisted synthetic COMP-1 (Page 2) -> NO promotion, both new, COMP-1 marked missing.
        // (c) LIFE-1 becomes a different car (2019 Subaru Outback) -> mints g2 and marks g1 missing across page boundary.
        const realStillVin = "0AA00000000000001";
        const realCompPage1 = "0BB00000000000001";
        const realCompPage2 = "9ZZ00000000000001";
        const day2 = DAY_1 + DAY_MS;

        const day2Cars = [
          makeVehicle({
            vin: realStillVin,
            stockNumber: "STILL-1",
            year: 2018,
            make: "Honda",
            model: "Civic",
          }),
          makeVehicle({
            vin: realCompPage1,
            stockNumber: "COMP-1",
            year: 2017,
            make: "Toyota",
            model: "Camry",
          }),
          ...fillers,
          makeVehicle({
            vin: realCompPage2,
            stockNumber: "COMP-1",
            year: 2017,
            make: "Toyota",
            model: "Camry",
          }),
          makeVehicle({
            vin: stillListedSynth,
            stockNumber: "STILL-1",
            year: 2018,
            make: "Honda",
            model: "Civic",
          }),
          makeVehicle({
            vin: lifeSynthG1,
            stockNumber: "LIFE-1",
            year: 2019,
            make: "Subaru",
            model: "Outback",
            availableDate: "2026-12-02",
          }),
        ];

        yield* stageAndReconcile("run-mp-2", "2026-12-02", day2, day2Cars);

        const day2Check = yield* sql<{
          vin: string;
          first_seen_at: number;
          missing_since_at: number | null;
        }>`SELECT vin, first_seen_at::float8 AS first_seen_at, missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle
          WHERE vin IN (${realStillVin}, ${stillListedSynth}, ${realCompPage1}, ${realCompPage2}, ${competeSynth}, ${lifeSynthG1}, ${lifeSynthG2})
          ORDER BY vin`;

        expect(day2Check).toEqual([
          { vin: realStillVin, first_seen_at: day2, missing_since_at: null },
          { vin: realCompPage1, first_seen_at: day2, missing_since_at: null },
          { vin: realCompPage2, first_seen_at: day2, missing_since_at: null },
          { vin: competeSynth, first_seen_at: DAY_1, missing_since_at: day2 },
          { vin: lifeSynthG1, first_seen_at: DAY_1, missing_since_at: day2 },
          { vin: lifeSynthG2, first_seen_at: day2, missing_since_at: null },
          { vin: stillListedSynth, first_seen_at: DAY_1, missing_since_at: null },
        ]);

        // Day 3 + Day 6 (3-night lifecycle spanning the 2,000-row page boundary):
        // LIFE-1 g1 ages out and is deleted on Day 6, while LIFE-1 g2 stays live with preserved first_seen_at = day2.
        const day3 = DAY_1 + 2 * DAY_MS;
        const day6 = DAY_1 + 5 * DAY_MS;
        yield* stageAndReconcile("run-mp-3", "2026-12-03", day3, day2Cars);
        yield* stageAndReconcile("run-mp-6", "2026-12-06", day6, day2Cars);

        const lifeRows = yield* sql<{
          vin: string;
          first_seen_at: number;
          last_seen_at: number;
          effective_last_seen_at: number;
          missing_since_at: number | null;
        }>`SELECT v.vin, v.first_seen_at::float8 AS first_seen_at, v.last_seen_at::float8 AS last_seen_at,
          (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at,
          v.missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle v
          JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
          WHERE v.vin IN (${lifeSynthG1}, ${lifeSynthG2}) ORDER BY v.vin`;

        expect(lifeRows).toEqual([
          {
            vin: lifeSynthG2,
            first_seen_at: day2,
            last_seen_at: day2,
            effective_last_seen_at: day6,
            missing_since_at: null,
          },
        ]);

        // Verify g2 generation bump + 3-night lifecycle literally straddling the 2,000-row page break
        // (1,999 real VINs + SPLIT-1:g1 at row 2,000 on Page 1, SPLIT-1:g2 at row 2,001 on Page 2).
        const yard2: CensusYard = { ...YARD, code: "yard-2", name: "Calton Yard 2" };

        const splitG1 = VehicleKey.format({
          source: YARD.source,
          yard: yard2.code,
          yardId: "SPLIT-1",
          gen: 1,
        });

        const splitG2 = VehicleKey.format({
          source: YARD.source,
          yard: yard2.code,
          yardId: "SPLIT-1",
          gen: 2,
        });

        if (!splitG1 || !splitG2) throw new Error("Invalid key");

        const y2Fillers = fillers.map((f, i) => ({
          ...f,
          vin: `2AA00000000${String(i + 1).padStart(6, "0")}`,
          locationCode: yard2.code,
          locationName: yard2.name,
        }));

        const stageY2 = (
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
                closureSha256: "c".repeat(64),
                startedAt: claimMs - 1_000,
                priorAccepted: vehicles.length,
                yards: [{ code: yard2.code, disposition: "accepted" }],
                parts: ["c".repeat(64)],
                expected: {
                  raw: vehicles.length,
                  processed: vehicles.length,
                  rejected: 0,
                  unique: vehicles.length,
                },
              };

              yield* sql`INSERT INTO inventory.source_census(source,day,run_id,closure_sha256,plan)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${"c".repeat(64)},${JSON.stringify(plan)}::jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_yard(source,day,run_id,code,ordinal,data)
                VALUES(${plan.source},${plan.day}::date,${plan.runId},${yard2.code},0,${JSON.stringify(yard2)}::jsonb)`;

              const rows = vehicles.map((v, idx) => ({ vin: v.vin, position: idx, data: v }));

              yield* sql`INSERT INTO inventory.source_census_vehicle(source,day,run_id,vin,code,ordinal,position,data)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${yard2.code},0,r.position,r.data
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;
              yield* sql`INSERT INTO inventory.source_census_observation(source,day,run_id,vin,code)
                SELECT ${plan.source},${plan.day}::date,${plan.runId},r.vin,${yard2.code}
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(vin text,position integer,data jsonb)`;

              return yield* reconcileCensusYards(plan, claimMs);
            }),
          );

        const y2Day1Car = makeVehicle({
          vin: splitG1,
          locationCode: yard2.code,
          locationName: yard2.name,
          stockNumber: "SPLIT-1",
          year: 2013,
          make: "Ford",
          model: "Escape",
          availableDate: "2026-12-01",
        });

        const y2Day2Car = makeVehicle({
          vin: splitG1,
          locationCode: yard2.code,
          locationName: yard2.name,
          stockNumber: "SPLIT-1",
          year: 2019,
          make: "Honda",
          model: "CR-V",
          availableDate: "2026-12-02",
        });

        // Day 1: 1,999 real VINs + SPLIT-1:g1 (row 2,000).
        yield* stageY2("run-y2-1", "2026-12-01", DAY_1, [...y2Fillers, y2Day1Car]);
        // Day 2: SPLIT-1 changes car -> mints g2 (row 2,001 on Page 2) while g1 stays at row 2,000 on Page 1.
        yield* stageY2("run-y2-2", "2026-12-02", day2, [...y2Fillers, y2Day2Car]);
        // Day 3: g1 (row 2,000, Page 1) and g2 (row 2,001, Page 2) literally split across the page break!
        yield* stageY2("run-y2-3", "2026-12-03", day3, [...y2Fillers, y2Day2Car]);
        // Day 6: g1 ages out (>3d missing) across the page break while g2 remains active.
        yield* stageY2("run-y2-6", "2026-12-06", day6, [...y2Fillers, y2Day2Car]);

        const splitRows = yield* sql<{
          vin: string;
          first_seen_at: number;
          last_seen_at: number;
          effective_last_seen_at: number;
          missing_since_at: number | null;
        }>`SELECT v.vin, v.first_seen_at::float8 AS first_seen_at, v.last_seen_at::float8 AS last_seen_at,
          (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at,
          v.missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle v
          JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
          WHERE v.vin IN (${splitG1}, ${splitG2}) ORDER BY v.vin`;

        expect(splitRows).toEqual([
          {
            vin: splitG2,
            first_seen_at: day2,
            last_seen_at: day2,
            effective_last_seen_at: day6,
            missing_since_at: null,
          },
        ]);

        // Verify facets match inventory count!
        const [counts] = yield* sql<{ inv: number; facets: number }>`
          SELECT
            (SELECT count(*)::int FROM inventory.vehicle WHERE source=${YARD.source} AND location_code=${YARD.code}) AS inv,
            (SELECT coalesce(sum(vehicles),0)::int FROM search.yard_point WHERE source=${YARD.source} AND location_code=${YARD.code}) AS facets`;

        expect(counts?.inv).toBe(counts?.facets);
      }),
    );
  });

  test("promotion preserves generation history across 2,001-row page breaks (identical on 1 page and 2 pages) and 60-day later reuse", async () => {
    await runDb(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        const runPromoReuseScenario = (yard: CensusYard, fillerCount: number, runPrefix: string) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO inventory.yard_arrival_baseline(source, location_code, established_at)
              VALUES(${yard.source}, ${yard.code}, ${DAY_1 - DAY_MS}) ON CONFLICT DO NOTHING`;

            const keyOf = (gen: number) => {
              const k = VehicleKey.format({
                source: yard.source,
                yard: yard.code,
                yardId: "X1",
                gen,
              });

              if (!k) throw new Error("Invalid synthetic key");

              return k;
            };

            const x1G1 = keyOf(1);
            const x1G2 = keyOf(2);
            const x1G3 = keyOf(3);
            const realHondaVin = `${runPrefix === "p2" ? "0AA" : "0BB"}00000000000001`;
            const vinPrefix = runPrefix === "p2" ? "3AA" : "4AA";

            const fillers = Array.from({ length: fillerCount }, (_, i) =>
              makeVehicle({
                vin: `${vinPrefix}00000000${String(i + 1).padStart(6, "0")}`,
                locationCode: yard.code,
                locationName: yard.name,
                stockNumber: `FIL-${i + 1}`,
                year: 2015,
                make: "Ford",
                model: "Focus",
              }),
            );

            const stage = (
              runId: string,
              day: string,
              claimMs: number,
              vehicles: readonly CensusVehicle[],
            ) =>
              sql.withTransaction(
                Effect.gen(function* () {
                  const plan: CensusPlan = {
                    source: yard.source,
                    day,
                    runId,
                    closureSha256: "d".repeat(64),
                    startedAt: claimMs - 1_000,
                    priorAccepted: vehicles.length,
                    yards: [{ code: yard.code, disposition: "accepted" }],
                    parts: ["d".repeat(64)],
                    expected: {
                      raw: vehicles.length,
                      processed: vehicles.length,
                      rejected: 0,
                      unique: vehicles.length,
                    },
                  };

                  yield* sql`INSERT INTO inventory.source_census(source,day,run_id,closure_sha256,plan)
                    VALUES(${plan.source},${plan.day}::date,${plan.runId},${"d".repeat(64)},${JSON.stringify(plan)}::jsonb)`;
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

            const day2 = DAY_1 + DAY_MS;
            const day3 = DAY_1 + 2 * DAY_MS;

            const toyota = makeVehicle({
              vin: x1G1,
              locationCode: yard.code,
              locationName: yard.name,
              stockNumber: "X1",
              year: 2018,
              make: "Toyota",
              model: "Camry",
              availableDate: "2026-12-01",
            });

            const honda = makeVehicle({
              vin: x1G1,
              locationCode: yard.code,
              locationName: yard.name,
              stockNumber: "X1",
              year: 2011,
              make: "Honda",
              model: "Civic",
              availableDate: "2026-12-02",
            });

            // Day 1: X1 = 2018 Toyota (g1).
            yield* stage(`${runPrefix}-1`, "2026-12-01", DAY_1, [...fillers, toyota]);
            // Day 2: X1 = 2011 Honda (g2); g1 marked missing.
            yield* stage(`${runPrefix}-2`, "2026-12-02", day2, [...fillers, honda]);
            // Day 3: Honda promoted to real VIN + VIN-less 2018 Toyota listed as X1 -> must mint g3!
            yield* stage(`${runPrefix}-3`, "2026-12-03", day3, [
              { ...honda, vin: realHondaVin },
              ...fillers,
              toyota,
            ]);

            const inv = yield* sql<{
              vin: string;
              year: number;
              make: string;
              first_seen_at: number;
              missing_since_at: number | null;
            }>`SELECT vin, year, make, first_seen_at::float8 AS first_seen_at,
              missing_since_at::float8 AS missing_since_at
              FROM inventory.vehicle
              WHERE source=${yard.source} AND location_code=${yard.code}
                AND vin IN (${realHondaVin}, ${x1G1}, ${x1G2}, ${x1G3})
              ORDER BY vin`;

            const [g3Search] = yield* sql<{ first_seen: number; alert_eligible: boolean }>`
              SELECT first_seen::float8 AS first_seen, alert_eligible
              FROM search.vehicle WHERE vin = ${x1G3}`;

            return { inv, g3Search, realHondaVin, x1G1, x1G3, day2, day3 };
          });

        // (a) Compare 1-page (5 fillers) vs 2-page (2,000 fillers -> 2,001+ rows across page break).
        const single = yield* runPromoReuseScenario(
          { ...YARD, code: "yard-1p", name: "Yard 1P" },
          5,
          "p1",
        );

        const multi = yield* runPromoReuseScenario(
          { ...YARD, code: "yard-2p", name: "Yard 2P" },
          2_000,
          "p2",
        );

        for (const r of [single, multi]) {
          expect(r.inv).toEqual([
            {
              vin: r.realHondaVin,
              year: 2011,
              make: "Honda",
              first_seen_at: r.day2,
              missing_since_at: null,
            },
            {
              vin: r.x1G1,
              year: 2018,
              make: "Toyota",
              first_seen_at: DAY_1,
              missing_since_at: r.day2,
            },
            {
              vin: r.x1G3,
              year: 2018,
              make: "Toyota",
              first_seen_at: r.day3,
              missing_since_at: null,
            },
          ]);
          expect(r.g3Search).toEqual({ first_seen: sec(r.day3), alert_eligible: true });
        }

        // (b) Single-page 60-day later reuse: promote X1:g1 to real VIN, then 60 days later list a different car as X1 -> mints g2, NEVER reuses g1!
        const r60G1 = syntheticKey("REUSE60", 1);
        const r60G2 = syntheticKey("REUSE60", 2);
        const realVin60 = "1HGCM82633A099999";

        const anchor = makeVehicle({
          vin: syntheticKey("ANCHOR60", 1),
          stockNumber: "ANCHOR60",
          year: 2019,
          make: "Subaru",
          model: "Outback",
        });

        yield* publishYard(
          [
            anchor,
            makeVehicle({
              vin: r60G1,
              stockNumber: "REUSE60",
              year: 2016,
              make: "Honda",
              model: "Civic",
              availableDate: "2026-12-01",
            }),
          ],
          DAY_1,
        );

        const day2 = DAY_1 + DAY_MS;

        const promo = yield* publishYard(
          [
            anchor,
            makeVehicle({
              vin: realVin60,
              stockNumber: "REUSE60",
              year: 2016,
              make: "Honda",
              model: "Civic",
              availableDate: "2026-12-01",
            }),
          ],
          day2,
        );

        expect(promo.promoted).toBe(1);

        // 60 days later, a different car is listed under REUSE60 without a VIN.
        const day62 = day2 + 60 * DAY_MS;

        yield* publishYard(
          [
            anchor,
            makeVehicle({
              vin: r60G1,
              stockNumber: "REUSE60",
              year: 2020,
              make: "Ford",
              model: "Escape",
              availableDate: "2027-02-01",
            }),
          ],
          day62,
        );

        const reusedRows = yield* sql<{ vin: string; first_seen_at: number }>`
          SELECT vin, first_seen_at::float8 AS first_seen_at FROM inventory.vehicle
          WHERE vin IN (${r60G1}, ${r60G2}) ORDER BY vin`;

        expect(reusedRows).toEqual([{ vin: r60G2, first_seen_at: day62 }]);
      }),
    );
  });
});
