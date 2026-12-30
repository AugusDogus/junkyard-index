import { afterAll, beforeAll, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, ManagedRuntime, Schema } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import { checkedSecond, seedInventory } from "../test/search-inventory.ts";
import type { BuyerAccess } from "./buyer-access.ts";
import { searchDashboard } from "./dashboard-search.ts";
import { distanceMeters } from "./search-distance.ts";
import { nearbyYardPairs, yardPairClause } from "./yard-point.ts";

const db = ManagedRuntime.make(PgliteClient.layer());

beforeAll(() => db.runPromise(seedInventory), 30_000);

afterAll(() => db.dispose());

const inRollback = <A, E>(name: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SAVEPOINT ${sql(name)}`;
        const result = yield* effect;
        yield* sql`ROLLBACK TO SAVEPOINT ${sql(name)}`;

        return result;
      }),
    );
  });

const drift = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`SELECT * FROM (
      SELECT source, location_code, service, (card #>> '{_geoloc,lat}')::float8 AS lat,
        (card #>> '{_geoloc,lng}')::float8 AS lng, count(*)::int AS vehicles
      FROM search.vehicle GROUP BY 1,2,3,4,5
    ) indexed FULL JOIN (SELECT * FROM search.yard_point WHERE vehicles > 0) points
      USING (source, location_code, service, lat, lng)
    WHERE indexed.vehicles IS DISTINCT FROM points.vehicles`;
});

test("yard points stay exact through every kind of vehicle write", async () => {
  await db.runPromise(
    inRollback(
      "point_writes",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        expect(yield* sql`SELECT FROM search.yard_point WHERE lat = 41.3`).toHaveLength(1);
        expect(yield* drift).toEqual([]);

        yield* sql`CREATE TEMP TABLE saved ON COMMIT DROP AS SELECT * FROM search.vehicle`;

        const writes: readonly Statement.Statement<object>[] = [
          sql`UPDATE search.vehicle SET card = jsonb_set(card, '{_geoloc,lat}', '35.5') WHERE year = 2016`,
          sql`UPDATE search.vehicle SET source = 'row52', location_code = 'moved' WHERE year = 2017`,
          sql`UPDATE search.vehicle SET service = 'both' WHERE year = 2018`,
          sql`UPDATE search.vehicle SET color = 'Blue'`,
          sql`UPDATE search.vehicle SET color = 'Red' WHERE false`,
          sql`DELETE FROM search.vehicle WHERE year = 2016`,
          sql`DELETE FROM search.vehicle`,
          sql`INSERT INTO search.vehicle SELECT * FROM saved`,
          sql`TRUNCATE search.vehicle`,
          sql`INSERT INTO search.vehicle SELECT * FROM saved WHERE year = 2017`,
        ];

        for (const write of writes) {
          yield* write;
          expect(yield* drift).toEqual([]);
        }
      }),
    ),
  );
});

// The order each page must follow, restated from the vehicle cards alone.
const orders = {
  distance: "meters, known DESC, arrival_ts DESC, vin",
  newest: "known DESC, arrival_ts DESC, vin DESC",
  oldest: "known DESC, arrival_ts, vin",
  relevance: "known DESC, arrival_ts DESC, vin",
  "year-desc": "year DESC, known DESC, arrival_ts DESC, vin",
  "year-asc": "year, known DESC, arrival_ts DESC, vin",
};

const RankedHit = Schema.Struct({
  vin: Schema.String,
  _rankingInfo: Schema.Struct({ geoDistance: Schema.Int }),
});

const rankedHits = Schema.decodeUnknownSync(Schema.Array(RankedHit));

test("nearby pages match a per-vehicle distance scan across split yards, ties and filters", async () => {
  const origin = { lat: 41.2, lng: -93 };
  const services = ["self_service", "both"];

  await db.runPromise(
    inRollback(
      "nearby_pages",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        // Split each yard over two shared points, one farther away, and mix services
        // so pages cross distance ties, yard boundaries and a location correction.
        yield* sql`UPDATE search.vehicle SET
          card = jsonb_set(card, '{_geoloc,lat}', CASE year % 3 WHEN 0 THEN '41.3' WHEN 1 THEN '41' ELSE '44' END::jsonb),
          service = CASE WHEN year = 2019 THEN 'both' ELSE service END`;

        const check = Effect.fnUntraced(function* (
          query: Record<string, string>,
          condition: Statement.Fragment,
          hiddenSources: BuyerAccess["hiddenSources"],
        ) {
          for (const [sort, order] of Object.entries(orders))
            for (const radius of sort === "distance" ? [null, 50, 250] : [50])
              for (const page of [0, 1, 4, 9]) {
                const near = yield* sql<{
                  vin: string;
                  geoDistance: number;
                  service: string;
                }>`SELECT vin, round(meters)::int AS "geoDistance", service FROM (
                    SELECT *, ${distanceMeters(sql, origin)} AS meters FROM search.vehicle
                  ) measured
                  WHERE ${condition}
                    AND ${hiddenSources.length ? sql`source NOT IN ${sql.in(hiddenSources)}` : sql`TRUE`}
                    AND ${radius === null ? sql`TRUE` : sql`meters <= ${Math.round(radius * 1609.344)}`}
                  ORDER BY ${sql.literal(order)}`;

                const shown = near.filter((row) => services.includes(row.service));

                const params = new URLSearchParams({
                  ...query,
                  lat: String(origin.lat),
                  lng: String(origin.lng),
                  sort,
                  page: String(page),
                });

                if (radius !== null) params.set("radius", String(radius));

                const result = yield* searchDashboard(params, checkedSecond * 1000, {
                  tier: "full",
                  hiddenSources,
                });

                expect(result.nbHits).toBe(shown.length);
                expect(result.extraFullServiceCount).toBe(
                  near.filter((row) => row.service === "full_service").length,
                );
                expect(
                  rankedHits(result.hits).map((hit) => [hit.vin, hit._rankingInfo.geoDistance]),
                ).toEqual(
                  shown.slice(page * 24, page * 24 + 24).map((row) => [row.vin, row.geoDistance]),
                );
              }
        });

        yield* check({}, sql`TRUE`, []);
        yield* check({}, sql`TRUE`, ["pullnsave"]);
        yield* check({ minYear: "2016", maxYear: "2018" }, sql`year BETWEEN 2016 AND 2018`, []);
        yield* check({ "makes[]": "Ford" }, sql`make = 'Ford'`, []);

        // Cover every yard-type scope and empty-radius behavior for countable nearby sorts.
        const scopes: ReadonlyArray<{
          readonly params: readonly [string, string][];
          readonly include: readonly string[];
          readonly countExtra: boolean;
        }> = [
          { params: [], include: ["self_service", "both"], countExtra: true },
          {
            params: [["yardTypes[]", "full_service"]],
            include: ["full_service", "both"],
            countExtra: false,
          },
          {
            params: [
              ["yardTypes[]", "self_service"],
              ["yardTypes[]", "full_service"],
            ],
            include: ["self_service", "full_service", "both"],
            countExtra: false,
          },
          {
            params: [["yardTypes", "all"]],
            include: ["self_service", "full_service", "both"],
            countExtra: false,
          },
        ];

        for (const scope of scopes)
          for (const [sort, order] of Object.entries(orders))
            for (const target of [
              { lat: origin.lat, lng: origin.lng, radius: 50, page: 0 },
              { lat: origin.lat, lng: origin.lng, radius: 50, page: 9 },
              { lat: 25.76, lng: -80.19, radius: 25, page: 0 },
            ]) {
              const near = yield* sql<{
                vin: string;
                geoDistance: number;
                service: string;
              }>`SELECT vin, round(meters)::int AS "geoDistance", service FROM (
                  SELECT *, ${distanceMeters(sql, target)} AS meters FROM search.vehicle
                ) measured
                WHERE meters <= ${Math.round(target.radius * 1609.344)}
                ORDER BY ${sql.literal(order)}`;

              const shown = near.filter((row) => scope.include.includes(row.service));

              const params = new URLSearchParams([
                ...scope.params,
                ["lat", String(target.lat)],
                ["lng", String(target.lng)],
                ["radius", String(target.radius)],
                ["sort", sort],
                ["page", String(target.page)],
              ]);

              const result = yield* searchDashboard(params, checkedSecond * 1000, {
                tier: "full",
                hiddenSources: [],
              });

              expect(result.nbHits).toBe(shown.length);
              expect(result.extraFullServiceCount).toBe(
                scope.countExtra ? near.filter((row) => row.service === "full_service").length : 0,
              );
              expect(
                rankedHits(result.hits).map((hit) => [hit.vin, hit._rankingInfo.geoDistance]),
              ).toEqual(
                shown
                  .slice(target.page * 24, target.page * 24 + 24)
                  .map((row) => [row.vin, row.geoDistance]),
              );
            }
      }),
    ),
  );
}, 60_000);

test("nearbyYardPairs lists visible (source, location_code) pairs inside the radius", async () => {
  await db.runPromise(
    inRollback(
      "nearby_yard_pairs",
      Effect.gen(function* () {
        const origin = { lat: 41.2, lng: -93 };

        const pairs = yield* nearbyYardPairs(origin, Math.round(500 * 1609.344), []);

        // The seed inventory has two yards near Iowa: ipullupull/example and
        // allied, plus pullnsave. All share lat/lng at (41, -93) or (41.3, -93).
        expect(pairs.length).toBeGreaterThan(0);

        expect(
          [...new Set(pairs.map((pair) => `${pair.source}/${pair.location_code}`))].length,
        ).toBe(pairs.length);

        // Hidden sources drop out of the result.
        const withoutAllied = yield* nearbyYardPairs(origin, Math.round(500 * 1609.344), [
          "allied",
        ]);

        expect(withoutAllied.every((pair) => pair.source !== "allied")).toBe(true);

        // Hidden yards drop out too.
        const withoutYard = yield* nearbyYardPairs(
          origin,
          Math.round(500 * 1609.344),
          [],
          [{ source: "pullnsave", code: "example" }],
        );

        expect(
          withoutYard.every(
            (pair) => !(pair.source === "pullnsave" && pair.location_code === "example"),
          ),
        ).toBe(true);

        // An ocean origin returns zero pairs.
        const empty = yield* nearbyYardPairs({ lat: 0, lng: -40 }, Math.round(25 * 1609.344), []);

        expect(empty).toEqual([]);
      }),
    ),
  );
}, 30_000);

test("searchDashboard short-circuits to empty hits when the radius matches no yards", async () => {
  await db.runPromise(
    inRollback(
      "empty_radius_short_circuit",
      Effect.gen(function* () {
        // Ocean coordinates: no yards within 25 mi.
        const params = new URLSearchParams([
          ["lat", "0"],
          ["lng", "-40"],
          ["radius", "25"],
          ["sort", "distance"],
        ]);

        const page = yield* searchDashboard(params, checkedSecond * 1000, {
          tier: "full",
          hiddenSources: [],
        });

        expect(page.nbHits).toBe(0);
        expect(page.extraFullServiceCount).toBe(0);
        expect(page.hits).toEqual([]);

        // Same short-circuit with a keyword query attached.
        const withText = new URLSearchParams([
          ["lat", "0"],
          ["lng", "-40"],
          ["radius", "25"],
          ["q", "audi sq5"],
        ]);

        const textPage = yield* searchDashboard(withText, checkedSecond * 1000, {
          tier: "full",
          hiddenSources: [],
        });

        expect(textPage.nbHits).toBe(0);
        expect(textPage.hits).toEqual([]);
      }),
    ),
  );
}, 30_000);

test("yardPairClause pins source/location_code pairs as a composite predicate", async () => {
  await db.runPromise(
    inRollback(
      "composite_yard_predicate",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const origin = { lat: 41.2, lng: -93 };
        const meters = Math.round(500 * 1609.344);

        const pairs = yield* nearbyYardPairs(origin, meters, []);
        expect(pairs.length).toBeGreaterThan(0);

        // Count via the composite IN predicate matches a radius-filtered scan.
        const viaComposite = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM search.vehicle WHERE ${yardPairClause(sql, pairs)}
        `;

        const viaRadius = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM (
            SELECT ${distanceMeters(sql, origin)} AS meters, source, location_code FROM search.vehicle
          ) m WHERE meters <= ${meters}
        `;

        expect(viaComposite[0]?.count).toBe(viaRadius[0]?.count);
      }),
    ),
  );
}, 30_000);

test("default browse with a year bound counts from the narrow projection on the receipt fallback", async () => {
  await db.runPromise(
    inRollback(
      "year_filter_receipt_fallback",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        // Invalidate the receipt so the fallback count runs against the exact table.
        yield* sql`UPDATE search.default_count_receipt SET valid = false WHERE singleton`;

        const params = new URLSearchParams([
          ["minYear", "2016"],
          ["maxYear", "2018"],
        ]);

        const page = yield* searchDashboard(params, checkedSecond * 1000, {
          tier: "full",
          hiddenSources: [],
        });

        const [truth] = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM search.vehicle
          WHERE year BETWEEN 2016 AND 2018 AND service IN ('self_service', 'both')
        `;

        expect(String(page.nbHits)).toBe(truth?.count ?? "0");
      }),
    ),
  );
}, 30_000);
