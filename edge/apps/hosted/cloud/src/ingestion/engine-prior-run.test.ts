import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { createInventory } from "../migrations/inventory.ts";
import {
  loadEnginePriorRunSnapshot,
  MAX_WORKER_ENGINE_PRIOR_VEHICLES,
  PriorRunSnapshotLoadError,
} from "./engine-prior-run.ts";

const setupDb = createInventory;

describe("loadEnginePriorRunSnapshot", () => {
  test("hydrates all live vehicles with sourceMake, sourceModel, exact photo URL, YYYY-MM-DD availableDate, and skips missing vehicles across pages", async () => {
    const db = PgliteClient.layer({});
    const legacyPhotoUrl = `/api/inventory-photos/${"a1b2c3d4".repeat(8)}`;

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupDb;
        const sql = yield* SqlClient.SqlClient;
        const nowMs = Date.parse("2026-12-28T12:00:00Z");

        yield* sql`INSERT INTO inventory.yard(source, code, name, operator, address, city, state, postal_code, lat, lng, website_url, phone, email, updated_at)
          VALUES
            ('joliet', 'joliet', 'Joliet U-Pull-It', 'Joliet U-Pull-It', '1014 E. Washington St', 'Joliet', 'IL', '60433', 41.5224678, -88.0560742, 'https://www.jolietupullit.com/inventory', '815-723-3011', 'jolietupullit@gmail.com', ${nowMs}),
            ('joliet', 'joliet-annex', 'Joliet Annex', 'Joliet U-Pull-It', '1020 E. Washington St', 'Joliet', 'IL', '60433', 41.523, -88.057, 'https://www.jolietupullit.com/inventory', '815-723-3011', 'jolietupullit@gmail.com', ${nowMs}),
            ('aero', 'aero', 'Aero Auto Parts', 'Aero', '100 Main St', 'Chicago', 'IL', '60601', 41.88, -87.63, 'https://aero.test', NULL, NULL, ${nowMs})`;

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model, color, stock_number,
            image_url, available_date, location_code, location_name, location_city, state, state_abbr,
            lat, lng, section, "row", space, details_url, parts_url, prices_url,
            engine, trim, transmission, first_seen_at, last_seen_at, missing_since_at, missing_run_count
          ) VALUES
            ('1FAHP2J89EG117594', 'joliet', 2014, 'Ford', 'Taurus', 'FORD', 'TAURUS SEL', 'Blue', 'STK075102',
             ${legacyPhotoUrl}, '2026-08-19T09:00:18.943Z', 'joliet', 'Joliet U-Pull-It', 'Joliet', 'Illinois', 'IL',
             41.5224678, -88.0560742, 'S1', '99', 'P2', 'https://www.jolietupullit.com/inventory#STK075102', NULL, NULL,
             '3.5L V6', 'SEL', 'Automatic', ${nowMs - 86_400_000}, ${nowMs}, NULL, 0),
            ('1C6RR7FT8DS500001', 'joliet', 2013, 'Ram', '1500', 'DODGE', 'RAM 1500', 'Silver', 'STK075103',
             'https://cdn.example.test/truck.jpg', '2026-08-20', 'joliet', 'Joliet U-Pull-It', 'Joliet', 'Illinois', 'IL',
             41.5224678, -88.0560742, NULL, '12', NULL, 'https://www.jolietupullit.com/inventory', NULL, NULL,
             NULL, NULL, NULL, ${nowMs - 86_400_000}, ${nowMs}, NULL, 0),
            ('19XFB2F59FE000001', 'joliet', 2015, 'Honda', 'Civic', 'HONDA', 'CIVIC LX', 'Red', 'STK075104',
             NULL, '2026-08-21', 'joliet-annex', 'Joliet Annex', 'Joliet', 'Illinois', 'IL',
             41.523, -88.057, NULL, '4', NULL, NULL, NULL, NULL,
             NULL, NULL, NULL, ${nowMs - 86_400_000}, ${nowMs}, NULL, 0),
            ('1G1ZT53806F100009', 'joliet', 2006, 'Chevrolet', 'Malibu', 'CHEVY', 'MALIBU', 'White', 'STK075105',
             NULL, '2026-08-10', 'joliet', 'Joliet U-Pull-It', 'Joliet', 'Illinois', 'IL',
             41.5224678, -88.0560742, NULL, '1', NULL, NULL, NULL, NULL,
             NULL, NULL, NULL, ${nowMs - 172_800_000}, ${nowMs - 86_400_000}, ${nowMs}, 1),
            ('2HGFG12878H500002', 'aero', 2008, 'Honda', 'Civic', 'HONDA', 'CIVIC', 'Black', 'AERO-1',
             NULL, '2026-08-20', 'aero', 'Aero Auto Parts', 'Chicago', 'Illinois', 'IL',
             41.88, -87.63, NULL, '2', NULL, NULL, NULL, NULL,
             NULL, NULL, NULL, ${nowMs - 86_400_000}, ${nowMs}, NULL, 0)`;

        // Use pageSize=1 to exercise multi-page keyset pagination.
        return yield* loadEnginePriorRunSnapshot("joliet", 1);
      }).pipe(Effect.provide(db)),
    );

    expect(snapshot.priorCountsByYard.get("joliet")).toBe(2);
    expect(snapshot.priorCountsByYard.get("joliet-annex")).toBe(1);
    expect(snapshot.priorCountsByYard.has("aero")).toBe(false);

    const jolietVehicles = snapshot.priorVehiclesByYard?.get("joliet") ?? [];
    const annexVehicles = snapshot.priorVehiclesByYard?.get("joliet-annex") ?? [];

    expect(jolietVehicles).toHaveLength(2);
    expect(annexVehicles).toHaveLength(1);

    const byVin = new Map(jolietVehicles.map((v) => [v.vin, v]));
    const taurus = byVin.get("1FAHP2J89EG117594");
    const ram = byVin.get("1C6RR7FT8DS500001");

    expect(taurus).toBeDefined();
    expect(taurus?.sourceMake).toBe("FORD");
    expect(taurus?.sourceModel).toBe("TAURUS SEL");
    expect(taurus?.imageUrl).toBe(legacyPhotoUrl);
    expect(taurus?.availableDate).toBe("2026-08-19");
    expect(taurus?.stockNumber).toBe("STK075102");
    expect(taurus?.detailsUrl).toBe("https://www.jolietupullit.com/inventory#STK075102");
    expect(taurus?.color).toBe("Blue");
    expect(taurus?.locationCode).toBe("joliet");
    expect(taurus?.row).toBe("99");

    expect(ram?.sourceMake).toBe("DODGE");
    expect(ram?.sourceModel).toBe("RAM 1500");
    expect(ram?.availableDate).toBe("2026-08-20");

    // Departed (`missing_since_at IS NOT NULL`) vehicle must be excluded.
    expect(byVin.has("1G1ZT53806F100009")).toBe(false);

    // Every yard with positive priorCount must have matching priorVehiclesByYard.
    for (const [yardCode, count] of snapshot.priorCountsByYard) {
      expect(count).toBeGreaterThan(0);
      expect(snapshot.priorVehiclesByYard?.get(yardCode)?.length).toBe(count);
    }
  });

  test("fails closed with PriorRunSnapshotLoadError when the database query fails (never fabricates an empty snapshot)", async () => {
    // No inventory schema created -> SQL query fails with missing relation.
    const db = PgliteClient.layer({});

    const outcome = await Effect.runPromise(
      loadEnginePriorRunSnapshot("joliet").pipe(Effect.result, Effect.provide(db)),
    );

    expect(Result.isFailure(outcome)).toBe(true);

    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toBeInstanceOf(PriorRunSnapshotLoadError);
      expect(outcome.failure.source).toBe("joliet");
      expect(outcome.failure.transient).toBe(true);
      expect(outcome.failure.message).toContain("inventory.vehicle");
    }
  });

  test("enforces MAX_WORKER_ENGINE_PRIOR_VEHICLES hard OOM guard with deterministic failure", async () => {
    expect(MAX_WORKER_ENGINE_PRIOR_VEHICLES).toBe(15_000);
    const db = PgliteClient.layer({});

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupDb;
        const sql = yield* SqlClient.SqlClient;
        const nowMs = Date.parse("2026-12-28T12:00:00Z");

        yield* sql`INSERT INTO inventory.yard(source, code, name, operator, address, city, state, postal_code, lat, lng, website_url, phone, email, updated_at)
          VALUES ('joliet', 'joliet', 'Joliet U-Pull-It', 'Joliet', '1014 E. Washington St', 'Joliet', 'IL', '60433', 41.52, -88.05, 'https://joliet.test', NULL, NULL, ${nowMs})`;

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model, color, stock_number,
            image_url, available_date, location_code, location_name, location_city, state, state_abbr,
            lat, lng, first_seen_at, last_seen_at, missing_since_at, missing_run_count
          ) VALUES
            ('1FAHP2J89EG117594', 'joliet', 2014, 'Ford', 'Taurus', 'FORD', 'TAURUS', 'Blue', 'STK1', NULL, '2026-12-28', 'joliet', 'Joliet', 'Joliet', 'Illinois', 'IL', 41.52, -88.05, ${nowMs}, ${nowMs}, NULL, 0),
            ('1C6RR7FT8DS500001', 'joliet', 2013, 'Ram', '1500', 'DODGE', 'RAM', 'Silver', 'STK2', NULL, '2026-12-28', 'joliet', 'Joliet', 'Joliet', 'Illinois', 'IL', 41.52, -88.05, ${nowMs}, ${nowMs}, NULL, 0),
            ('19XFB2F59FE000001', 'joliet', 2015, 'Honda', 'Civic', 'HONDA', 'CIVIC', 'Red', 'STK3', NULL, '2026-12-28', 'joliet', 'Joliet', 'Joliet', 'Illinois', 'IL', 41.52, -88.05, ${nowMs}, ${nowMs}, NULL, 0)`;

        return yield* loadEnginePriorRunSnapshot("joliet", 2, 2).pipe(Effect.result);
      }).pipe(Effect.provide(db)),
    );

    expect(Result.isFailure(outcome)).toBe(true);

    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toBeInstanceOf(PriorRunSnapshotLoadError);
      expect(outcome.failure.transient).toBe(false);
      expect(outcome.failure.message).toContain("Cloudflare Worker memory limit");
    }
  });
});
