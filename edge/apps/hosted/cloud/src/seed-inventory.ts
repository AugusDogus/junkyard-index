import { createHash } from "node:crypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import {
  decodeFrame,
  decodeStored,
  InventoryDigest,
  type InventoryRow,
  InventorySeedError,
} from "./inventory/snapshot.ts";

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

      const source = { yard: new InventoryDigest(), vehicle: new InventoryDigest() };
      const bytes = createHash("sha256");

      const frames = Stream.fromReadableStream({
        evaluate: () => Bun.file(file).stream(),
        onError: () =>
          new InventorySeedError({
            message:
              "Inventory snapshot read failed. Check the file and retry with its original checksum.",
          }),
      }).pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            bytes.update(chunk);
          }),
        ),
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((line) => line.length > 0),
        Stream.mapEffect(decodeFrame),
        Stream.grouped(500),
      );

      yield* Stream.runForEach(frames, (batch) =>
        Effect.gen(function* () {
          const yards: InventoryRow[] = [];
          const vehicles: InventoryRow[] = [];

          for (const { table, row } of batch) {
            source[table].append(table, row);
            (table === "yard" ? yards : vehicles).push(row);
          }

          if (yards.length)
            yield* sql`INSERT INTO inventory.yard SELECT * FROM jsonb_populate_recordset(NULL::inventory.yard, ${JSON.stringify(yards)}::jsonb)`;

          if (vehicles.length)
            yield* sql`INSERT INTO inventory.vehicle SELECT * FROM jsonb_populate_recordset(NULL::inventory.vehicle, ${JSON.stringify(vehicles)}::jsonb)`;
        }),
      );

      if (bytes.digest("hex") !== expected)
        return yield* new InventorySeedError({
          message:
            "The snapshot checksum differs from the capture. The seed transaction will roll back.",
        });

      const digests = { yard: source.yard.finish(), vehicle: source.vehicle.finish() };

      for (const table of ["yard", "vehicle"] as const) {
        const stored = new InventoryDigest();

        const rows =
          table === "yard"
            ? sql`SELECT row_to_json(y)::text AS body FROM inventory.yard y ORDER BY source COLLATE "C", code COLLATE "C"`
                .stream
            : sql`SELECT row_to_json(v)::text AS body FROM inventory.vehicle v ORDER BY vin`.stream;

        yield* Stream.runForEach(rows, (data) =>
          decodeStored(data).pipe(Effect.map(({ body }) => stored.append(table, body))),
        );

        if (stored.count !== source[table].count || stored.finish() !== digests[table])
          return yield* new InventorySeedError({
            message: `Read-back verification failed for ${table}. The seed transaction will roll back. Compare the table schema with the captured fields.`,
          });
      }

      yield* sql`INSERT INTO inventory.seed(singleton, sha256, yards, vehicles) VALUES (true, ${expected}, ${source.yard.count}, ${source.vehicle.count})`;

      return {
        status: "verified",
        yards: source.yard.count,
        vehicles: source.vehicle.count,
        digests,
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
