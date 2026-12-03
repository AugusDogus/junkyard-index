import { PgClient } from "@effect/sql-pg";
import { VINPLUS_TENANTS } from "@junkyard-index/crawlers/vinplus-roster";
import { expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { userInfo } from "node:os";
import type { CensusVehicle } from "../publication/contracts.ts";
import { reconcileYardInventory } from "../publication/reconcile-yard.ts";

const socket = process.env.TEST_PG_SOCKET;

test.skipIf(!socket)(
  "preserves listing timestamps and rejects delayed observations from another publisher",
  async () => {
    if (!socket || !/^\/tmp\/jyi-postgres\.[A-Za-z0-9]+$/.test(socket))
      throw Error("Use the disposable Postgres test wrapper.");

    const tenant = VINPLUS_TENANTS[0];

    if (!tenant) throw Error("Missing VinPlus fixture yard.");
    const { yard } = tenant;

    const listing: CensusVehicle = {
      vin: "1FAEXAMPLE0000001",
      source: "vinplus",
      year: 1970,
      make: "Ford",
      model: "Falcon",
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: "Idaho",
      stateAbbr: yard.state,
      lat: yard.lat,
      lng: yard.lng,
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      section: null,
      row: null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const collision = { ...listing, vin: "1FAEXAMPLE0000002" };
    const vehicles = [listing, collision];
    const observedVins = vehicles.map((v) => v.vin);
    const scope = { source: yard.source, code: yard.code, keepsOwner: () => false };
    const slice = { vehicles, yards: [yard], observedVins };

    const url = Redacted.make(
      "postgresql://" + userInfo().username + "@localhost/postgres?host=" + socket,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0) ON CONFLICT DO NOTHING`;
        yield* sql.withTransaction(reconcileYardInventory(slice, 1000, scope));
        const explicit = new Set([collision.vin]);

        const change = yield* sql.withTransaction(
          reconcileYardInventory({ ...slice, explicitlyObservedVins: explicit }, 3000, scope),
        );

        expect(change.upserted).toBe(0);
        expect(change.projected).toBe(0);
        expect(
          yield* sql`SELECT last_seen_at::int AS seen, observed_at::int AS observation
      FROM inventory.vehicle LEFT JOIN inventory.vehicle_observation USING(vin)
      WHERE source='vinplus' ORDER BY vin`,
        ).toEqual([
          { seen: 1000, observation: 3000 },
          { seen: 3000, observation: null },
        ]);

        expect(
          yield* Effect.isFailure(
            sql`UPDATE inventory.vehicle SET last_seen_at=2000 WHERE vin=${listing.vin}`,
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            sql`UPDATE inventory.vehicle SET missing_since_at=2000 WHERE vin=${listing.vin}`,
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(sql`DELETE FROM inventory.vehicle WHERE vin=${listing.vin}`),
        ).toBe(true);
        expect(
          yield* sql`SELECT observed_at::int AS observation FROM inventory.vehicle_observation WHERE vin=${listing.vin}`,
        ).toEqual([{ observation: 3000 }]);

        const other = { ...yard, source: "row52", code: "another-yard" } as const;

        const overlaps = {
          yards: [other],
          vehicles: [{ ...listing, source: other.source, locationCode: other.code }],
          observedVins: [listing.vin],
        };

        const reclaim = (ms: number) =>
          sql.withTransaction(
            reconcileYardInventory(overlaps, ms, { ...other, keepsOwner: () => false }),
          );

        expect(String(yield* Effect.flip(reclaim(2000)))).toContain("newer observation");
        expect((yield* reclaim(4000)).upserted).toBe(1);
        expect(
          yield* sql`SELECT source,last_seen_at::int AS seen FROM inventory.vehicle WHERE vin=${listing.vin}`,
        ).toEqual([{ source: "row52", seen: 4000 }]);

        expect(
          yield* sql`SELECT vin FROM inventory.vehicle_observation WHERE vin=${listing.vin}`,
        ).toEqual([]);
        yield* sql`UPDATE inventory.vehicle SET missing_since_at=3500,missing_run_count=1 WHERE vin=${collision.vin}`;

        const restored = yield* sql.withTransaction(
          reconcileYardInventory(
            {
              ...slice,
              vehicles: [],
              observedVins: [collision.vin],
              explicitlyObservedVins: explicit,
            },
            5000,
            scope,
            { vins: [collision.vin], baselined: true, reprojectYard: false },
          ),
        );

        expect(restored.restored).toBe(1);
        expect(
          yield* sql`SELECT last_seen_at::int AS seen,missing_since_at AS missing FROM inventory.vehicle WHERE vin=${collision.vin}`,
        ).toEqual([{ seen: 5000, missing: null }]);
      }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false }))),
    );
  },
);
