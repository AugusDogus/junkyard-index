import { PgClient } from "@effect/sql-pg";
import { CALTON_YARD } from "@junkyard-index/crawlers/calton-yard";
import { expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { userInfo } from "node:os";
import type { CensusVehicle } from "../publication/contracts.ts";
import { reconcileYardInventory } from "../publication/reconcile-yard.ts";

const socket = process.env.TEST_PG_SOCKET;

test.skipIf(!socket)(
  "keeps an unchanged Calton listing clock and refreshes a rejected donor's presence",
  async () => {
    if (!socket || !/^\/tmp\/jyi-postgres\.[A-Za-z0-9]+$/.test(socket))
      throw Error("Run this test through the disposable Postgres wrapper.");

    const yard = CALTON_YARD;

    const listing: CensusVehicle = {
      vin: "CALTON-ACCEPTED",
      source: yard.source,
      year: 2015,
      make: "Ford",
      model: "Focus",
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: "Maryland",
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

    const rejected = { ...listing, vin: "CALTON-OBSERVED" };
    const observedVins = [listing.vin, rejected.vin];
    const scope = { source: yard.source, code: yard.code, keepsOwner: () => false };
    const slice = { vehicles: [listing, rejected], yards: [yard], observedVins };

    const url = Redacted.make(
      "postgresql://" + userInfo().username + "@localhost/postgres?host=" + socket,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0) ON CONFLICT DO NOTHING`;
        yield* sql.withTransaction(reconcileYardInventory(slice, 1000, scope));

        const next = {
          ...slice,
          vehicles: [listing],
          explicitlyObservedVins: new Set([rejected.vin]),
        };

        yield* sql.withTransaction(reconcileYardInventory(next, 3000, scope));
        expect(
          yield* sql`SELECT v.vin,first_seen_at::int AS first,last_seen_at::int AS last,
      observed_at::int AS observed FROM inventory.vehicle v LEFT JOIN inventory.vehicle_observation USING(vin)
      WHERE v.source='calton' ORDER BY v.vin`,
        ).toEqual([
          { vin: listing.vin, first: 1000, last: 1000, observed: 3000 },
          { vin: rejected.vin, first: 1000, last: 3000, observed: null },
        ]);
        expect(
          yield* Effect.isFailure(sql.withTransaction(reconcileYardInventory(next, 2000, scope))),
        ).toBe(true);
      }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false }))),
    );
  },
);
