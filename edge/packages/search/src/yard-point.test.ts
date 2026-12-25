import { afterAll, beforeAll, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, ManagedRuntime, Schema } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import { checkedSecond, seedInventory } from "../test/search-inventory.ts";
import type { BuyerAccess } from "./buyer-access.ts";
import { searchDashboard } from "./dashboard-search.ts";
import { distanceMeters } from "./search-distance.ts";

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
