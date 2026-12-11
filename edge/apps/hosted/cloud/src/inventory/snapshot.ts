import { createHash, type Hash } from "node:crypto";
import { Effect, Schema, Stream } from "effect";

import { SqlClient } from "effect/sql";

export class InventorySeedError extends Schema.TaggedError<InventorySeedError>()(
  "InventorySeedError",
  { message: Schema.String },
) {}

const Table = Schema.Literals(["yard", "vehicle"]);

export type InventoryTable = typeof Table.Type;

const Row = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Null]));

export type InventoryRow = typeof Row.Type;

const Frame = Schema.Struct({ table: Table, row: Row });

const malformed = () =>
  new InventorySeedError({
    message: "Invalid inventory record. Capture a fresh snapshot before seeding.",
  });

const decodeFrame = (line: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Frame))(line).pipe(Effect.mapError(malformed));

const decodeStored = Schema.decodeUnknownEffect(
  Schema.Struct({ body: Schema.fromJsonString(Row) }),
);

export class InventoryDigest {
  #hash = createHash("sha256");
  count = 0;
  append(table: InventoryTable, row: InventoryRow) {
    const cells = Object.keys(row)
      .sort()
      .map((name) => {
        const value = row[name];

        return [name, (name === "lat" || name === "lng") && value !== null ? Number(value) : value];
      });

    this.#hash.update(JSON.stringify([table, cells]) + "\n");
    this.count++;
  }
  finish() {
    return this.#hash.digest("hex");
  }
}

export const snapshotBatches = (file: string, bytes: Hash) =>
  Stream.fromReadableStream({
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

export const inventoryReadback = (table: InventoryTable) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const stored = new InventoryDigest();

    const rows =
      table === "yard"
        ? sql`SELECT row_to_json(y)::text AS body FROM inventory.yard y ORDER BY source COLLATE "C", code COLLATE "C"`
            .stream
        : sql`SELECT row_to_json(v)::text AS body FROM inventory.vehicle v ORDER BY vin`.stream;

    yield* Stream.runForEach(rows, (data) =>
      decodeStored(data).pipe(Effect.map(({ body }) => stored.append(table, body))),
    );

    return stored;
  });
