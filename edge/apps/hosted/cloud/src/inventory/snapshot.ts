import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";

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

export const decodeFrame = (line: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Frame))(line).pipe(Effect.mapError(malformed));

export const decodeStored = Schema.decodeUnknownEffect(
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
