import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Predicate, Result } from "effect";
import { SqlClient } from "effect/sql";
import { createInventory } from "../migrations/inventory.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import {
  decodeEnginePriorRunSnapshotBytes,
  enginePriorSnapshotR2Key,
  loadEnginePriorRunSnapshot,
  MAX_WORKER_ENGINE_PRIOR_VEHICLES,
  PriorRunSnapshotLoadError,
  streamEnginePriorRunSnapshotToR2,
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

interface MemoryHandoffBucketHandle {
  readonly bucket: HandoffBucket;
  readonly objects: Map<string, Uint8Array>;
}

function createMemoryHandoffBucket(): MemoryHandoffBucketHandle {
  const objects = new Map<string, Uint8Array>();

  const bucket: HandoffBucket = {
    put: (key, value) =>
      Effect.sync(() => {
        const bytes = Predicate.isString(value)
          ? new TextEncoder().encode(value)
          : new Uint8Array(value);

        objects.set(key, bytes);
      }),
    get: (key) =>
      Effect.sync(() => {
        const bytes = objects.get(key);

        if (bytes === undefined) return null;

        const copy = new Uint8Array(bytes);

        return {
          text: () => Effect.succeed(new TextDecoder().decode(copy)),
          arrayBuffer: () =>
            Effect.succeed(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
        };
      }),
  };

  return { bucket, objects };
}

describe("streamEnginePriorRunSnapshotToR2", () => {
  test("streams >15,000 live vehicles via keyset pagination into R2 and round-trips identically to PriorRunSnapshot", async () => {
    const db = PgliteClient.layer({});
    const { bucket, objects } = createMemoryHandoffBucket();
    const totalLiveVehicles = MAX_WORKER_ENGINE_PRIOR_VEHICLES + 1_250; // 16,250 (> 15k cap)
    const yardCodes = ["row52-alpha", "row52-beta", "row52-gamma", "row52-delta"] as const;

    const key = enginePriorSnapshotR2Key({
      day: "2026-12-30",
      source: "row52",
      runId: "cf-row52-2026-12-30-1",
    });

    expect(key).toBe("engine-parts/2026-12-30/row52/cf-row52-2026-12-30-1/prior-snapshot.json.gz");

    const { summary, directSnapshot } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupDb;
        const sql = yield* SqlClient.SqlClient;
        const nowMs = Date.parse("2026-12-30T12:00:00Z");

        yield* sql`INSERT INTO inventory.yard(source, code, name, operator, address, city, state, postal_code, lat, lng, website_url, phone, email, updated_at)
          VALUES
            ('row52', 'row52-alpha', 'Row52 Alpha', 'Row52', '100 Main St', 'Oakland', 'CA', '94601', 37.8, -122.2, 'https://row52.test/alpha', NULL, NULL, ${nowMs}),
            ('row52', 'row52-beta', 'Row52 Beta', 'Row52', '200 Main St', 'Sacramento', 'CA', '95814', 38.5, -121.4, 'https://row52.test/beta', NULL, NULL, ${nowMs}),
            ('row52', 'row52-gamma', 'Row52 Gamma', 'Row52', '300 Main St', 'Fresno', 'CA', '93721', 36.7, -119.7, 'https://row52.test/gamma', NULL, NULL, ${nowMs}),
            ('row52', 'row52-delta', 'Row52 Delta', 'Row52', '400 Main St', 'San Jose', 'CA', '95112', 37.3, -121.8, 'https://row52.test/delta', NULL, NULL, ${nowMs}),
            ('pyp', 'pyp-1', 'PYP One', 'PYP', '500 Main St', 'Mesa', 'AZ', '85201', 33.4, -111.8, 'https://pyp.test/1', NULL, NULL, ${nowMs})`;

        // Bulk-insert 16,250 live vehicles across 4 yards using generate_series
        // so PGlite executes in milliseconds.
        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model, color, stock_number,
            image_url, available_date, location_code, location_name, location_city, state, state_abbr,
            lat, lng, section, "row", space, details_url, parts_url, prices_url,
            engine, trim, transmission, first_seen_at, last_seen_at, missing_since_at, missing_run_count
          )
          SELECT
            '1FAHP2J89' || lpad(g::text, 8, '0'),
            'row52',
            2005 + (g % 20),
            'Ford',
            'Focus',
            'FORD',
            'FOCUS SE',
            CASE WHEN g % 2 = 0 THEN 'Blue' ELSE NULL END,
            'STK-' || g::text,
            CASE WHEN g % 3 = 0 THEN 'https://cdn.row52.test/' || g::text || '.jpg' ELSE NULL END,
            '2026-12-29T08:30:00.000Z',
            (ARRAY['row52-alpha', 'row52-beta', 'row52-gamma', 'row52-delta'])[1 + (g % 4)],
            'Row52 Yard ' || (1 + (g % 4))::text,
            'Oakland',
            'California',
            'CA',
            37.8,
            -122.2,
            NULL,
            ((g % 50) + 1)::text,
            NULL,
            'https://row52.test/v/' || g::text,
            NULL,
            NULL,
            NULL,
            NULL,
            NULL,
            ${nowMs - 86_400_000},
            ${nowMs},
            NULL,
            0
          FROM generate_series(1, ${totalLiveVehicles}) AS g`;

        // Insert a departed row52 vehicle and an unrelated pyp vehicle (both must be excluded).
        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model, color, stock_number,
            image_url, available_date, location_code, location_name, location_city, state, state_abbr,
            lat, lng, first_seen_at, last_seen_at, missing_since_at, missing_run_count
          ) VALUES
            ('1G1ZT53806F999999', 'row52', 2010, 'Chevrolet', 'Malibu', 'CHEVY', 'MALIBU', 'White', 'DEP-1',
             NULL, '2026-12-01', 'row52-alpha', 'Row52 Alpha', 'Oakland', 'California', 'CA', 37.8, -122.2,
             ${nowMs - 172_800_000}, ${nowMs - 86_400_000}, ${nowMs}, 1),
            ('2HGFG12878H888888', 'pyp', 2012, 'Honda', 'Civic', 'HONDA', 'CIVIC', 'Black', 'PYP-1',
             NULL, '2026-12-28', 'pyp-1', 'PYP One', 'Mesa', 'Arizona', 'AZ', 33.4, -111.8,
             ${nowMs - 86_400_000}, ${nowMs}, NULL, 0)`;

        const streamed = yield* streamEnginePriorRunSnapshotToR2("row52", bucket, key, 5_000);
        const direct = yield* loadEnginePriorRunSnapshot("row52", 5_000, totalLiveVehicles + 100);

        return { summary: streamed, directSnapshot: direct };
      }).pipe(Effect.provide(db)),
    );

    expect(summary.key).toBe(key);
    expect(summary.vehicleCount).toBe(totalLiveVehicles);
    expect(summary.yardCount).toBe(yardCodes.length);
    expect(summary.compressedBytes).toBeGreaterThan(0);
    // Compressed snapshot for 16,250 rows stays compact (< 2 MiB).
    expect(summary.compressedBytes).toBeLessThan(2 * 1024 * 1024);

    const storedBytes = objects.get(key);

    expect(storedBytes).toBeDefined();

    if (storedBytes === undefined) throw new Error("Expected snapshot bytes in R2.");

    const decoded = await Effect.runPromise(
      decodeEnginePriorRunSnapshotBytes(storedBytes, "row52"),
    );

    expect(decoded.priorCountsByYard).toEqual(directSnapshot.priorCountsByYard);
    expect(decoded.priorVehiclesByYard?.size).toBe(yardCodes.length);

    let decodedTotal = 0;

    for (const yardCode of yardCodes) {
      const decodedYard = decoded.priorVehiclesByYard?.get(yardCode);
      const directYard = directSnapshot.priorVehiclesByYard?.get(yardCode);

      expect(decodedYard).toBeDefined();
      expect(directYard).toBeDefined();
      expect(decodedYard).toEqual(directYard);
      decodedTotal += decodedYard?.length ?? 0;
    }

    expect(decodedTotal).toBe(totalLiveVehicles);
    // Verify availableDate normalized to YYYY-MM-DD and departed/other-source VINs excluded.
    const alphaFirst = decoded.priorVehiclesByYard?.get("row52-alpha")?.[0];

    expect(alphaFirst?.availableDate).toBe("2026-12-29");
    expect(alphaFirst?.sourceMake).toBe("FORD");
    expect(alphaFirst?.sourceModel).toBe("FOCUS SE");
    expect(
      decoded.priorVehiclesByYard?.get("row52-alpha")?.some((v) => v.vin === "1G1ZT53806F999999"),
    ).toBe(false);
    expect(decoded.priorCountsByYard.has("pyp-1")).toBe(false);
  });

  test("handles zero live vehicles cleanly and decodes to empty maps", async () => {
    const db = PgliteClient.layer({});
    const { bucket, objects } = createMemoryHandoffBucket();
    const key = enginePriorSnapshotR2Key({ day: "2026-12-30", source: "pyp", runId: "run-empty" });

    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupDb;

        return yield* streamEnginePriorRunSnapshotToR2("pyp", bucket, key);
      }).pipe(Effect.provide(db)),
    );

    expect(summary.vehicleCount).toBe(0);
    expect(summary.yardCount).toBe(0);

    const bytes = objects.get(key);

    if (bytes === undefined) throw new Error("Expected empty snapshot bytes in R2.");

    const decoded = await Effect.runPromise(decodeEnginePriorRunSnapshotBytes(bytes, "pyp"));

    expect(decoded.priorCountsByYard.size).toBe(0);
    expect(decoded.priorVehiclesByYard?.size).toBe(0);
  });

  test("fails closed on R2 put failure and rejects corrupt or mismatched source snapshots on decode", async () => {
    const db = PgliteClient.layer({});

    const failingBucket: HandoffBucket = {
      put: () => Effect.fail(new Error("R2 503 unavailable")),
      get: () => Effect.succeed(null),
    };

    const putOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupDb;

        return yield* streamEnginePriorRunSnapshotToR2(
          "pullapart",
          failingBucket,
          "engine-parts/2026-12-30/pullapart/r1/prior-snapshot.json.gz",
        ).pipe(Effect.result);
      }).pipe(Effect.provide(db)),
    );

    expect(Result.isFailure(putOutcome)).toBe(true);

    if (Result.isFailure(putOutcome)) {
      expect(putOutcome.failure).toBeInstanceOf(PriorRunSnapshotLoadError);
      expect(putOutcome.failure.transient).toBe(true);
    }

    const corruptDecode = await Effect.runPromise(
      decodeEnginePriorRunSnapshotBytes(new Uint8Array([1, 2, 3]), "pullapart").pipe(Effect.result),
    );

    expect(Result.isFailure(corruptDecode)).toBe(true);

    if (Result.isFailure(corruptDecode)) {
      expect(corruptDecode.failure).toBeInstanceOf(PriorRunSnapshotLoadError);
      expect(corruptDecode.failure.transient).toBe(false);
    }

    const { bucket, objects } = createMemoryHandoffBucket();
    const key = "engine-parts/2026-12-30/row52/r2/prior-snapshot.json.gz";

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupDb;

        return yield* streamEnginePriorRunSnapshotToR2("row52", bucket, key);
      }).pipe(Effect.provide(db)),
    );

    const bytes = objects.get(key);

    if (bytes === undefined) throw new Error("Expected snapshot bytes.");

    const mismatchDecode = await Effect.runPromise(
      decodeEnginePriorRunSnapshotBytes(bytes, "pullapart").pipe(Effect.result),
    );

    expect(Result.isFailure(mismatchDecode)).toBe(true);

    if (Result.isFailure(mismatchDecode)) {
      expect(mismatchDecode.failure.message).toContain("source mismatch");
    }
  });
});
