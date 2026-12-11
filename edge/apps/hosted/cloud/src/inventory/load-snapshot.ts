import { createHash } from "node:crypto";
import { Effect, Stream } from "effect";
import { SqlClient } from "effect/sql";
import {
  InventoryDigest,
  InventorySeedError,
  inventoryReadback,
  snapshotBatches,
  type InventoryRow,
} from "./snapshot.ts";

export const loadSnapshot = (
  file: string,
  expected: string,
  destination: "inventory" | "staging" | "verify",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const digests = { yard: new InventoryDigest(), vehicle: new InventoryDigest() };
    const bytes = createHash("sha256");
    yield* Stream.runForEach(snapshotBatches(file, bytes), (batch) =>
      Effect.gen(function* () {
        const yards: InventoryRow[] = [];
        const vehicles: InventoryRow[] = [];

        for (const { table, row } of batch) {
          digests[table].append(table, row);
          (table === "yard" ? yards : vehicles).push(row);
        }

        if (destination === "verify") return;

        const yardTable =
          destination === "inventory" ? sql`inventory.yard` : sql`pg_temp.incoming_yard`;

        const vehicleTable =
          destination === "inventory" ? sql`inventory.vehicle` : sql`pg_temp.incoming_vehicle`;

        if (yards.length)
          yield* sql`INSERT INTO ${yardTable} SELECT * FROM jsonb_populate_recordset(NULL::inventory.yard,${JSON.stringify(yards)}::jsonb)`;

        if (vehicles.length)
          yield* sql`INSERT INTO ${vehicleTable} SELECT * FROM jsonb_populate_recordset(NULL::inventory.vehicle,${JSON.stringify(vehicles)}::jsonb)`;
      }),
    );

    if (bytes.digest("hex") !== expected)
      return yield* new InventorySeedError({
        message:
          "Snapshot SHA-256 differs from the capture receipt. The transaction will roll back.",
      });

    return {
      yard: { count: digests.yard.count, sha256: digests.yard.finish() },
      vehicle: { count: digests.vehicle.count, sha256: digests.vehicle.finish() },
    };
  });

export const verifyInventory = (expected: Effect.Success<ReturnType<typeof loadSnapshot>>) =>
  Effect.gen(function* () {
    for (const table of ["yard", "vehicle"] as const) {
      const stored = yield* inventoryReadback(table);

      if (stored.count !== expected[table].count || stored.finish() !== expected[table].sha256)
        return yield* new InventorySeedError({
          message: `Read-back verification failed for ${table}. The transaction will roll back. Compare the database with the specified snapshot.`,
        });
    }
  });
