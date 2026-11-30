import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { InventorySeedError } from "./inventory/snapshot.ts";
import { loadSnapshot, verifyInventory } from "./inventory/load-snapshot.ts";

const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const file = process.argv[2];

  const expected = yield* Schema.decodeUnknownEffect(Sha256)(process.argv[3]).pipe(
    Effect.mapError(
      () =>
        new InventorySeedError({
          message: "Pass the snapshot filename and the SHA-256 printed by capture:inventory.",
        }),
    ),
  );

  if (!file)
    return yield* new InventorySeedError({
      message: "Pass the private inventory snapshot filename.",
    });

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.seed, inventory.yard, inventory.vehicle IN SHARE ROW EXCLUSIVE MODE`;
      const seedRows = yield* sql`SELECT sha256 FROM inventory.seed`;

      if (seedRows.some((row) => row.sha256 === expected)) return { status: "previously loaded" };

      const nonempty =
        yield* sql`SELECT 1 WHERE EXISTS (SELECT FROM inventory.yard) OR EXISTS (SELECT FROM inventory.vehicle)`;

      if (seedRows.length || nonempty.length)
        return yield* new InventorySeedError({
          message:
            "The candidate already has inventory. Use ingestion to reconcile changes. Seeding requires an empty database.",
        });

      const source = yield* loadSnapshot(file, expected, "inventory");
      yield* verifyInventory(source);

      yield* sql`INSERT INTO inventory.seed(singleton, sha256, yards, vehicles) VALUES (true, ${expected}, ${source.yard.count}, ${source.vehicle.count})`;

      return {
        status: "verified",
        yards: source.yard.count,
        vehicles: source.vehicle.count,
        digests: { yard: source.yard.sha256, vehicle: source.vehicle.sha256 },
      };
    }),
  );
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* seed.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Postgres inventory seed", receipt);
  }),
);
