import { isDeepStrictEqual } from "node:util";
import { projectVehicle, Vehicle, Yard } from "@junkyard-index/inventory";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

const Table = Schema.Struct({
  columns: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Array(Schema.Json)),
});

const Projected = Schema.StructWithRest(Schema.Struct({ objectID: Schema.NonEmptyString }), [
  Schema.JsonObject,
]);

export const Capture = Schema.Struct({
  raw: Schema.Struct({ vehicles: Table, yards: Table }),
  projection: Schema.Array(Projected),
});

function unpack(table: typeof Table.Type) {
  return Effect.gen(function* () {
    if (
      new Set(table.columns).size !== table.columns.length ||
      table.rows.some((row) => row.length !== table.columns.length)
    )
      return yield* new CaptureFailed({
        message: "Raw table has duplicate columns or a row of the wrong width.",
      });

    return table.rows.map((row) =>
      Object.fromEntries(table.columns.map((column, i) => [column, row[i]])),
    );
  });
}

type RecordFields = typeof Projected.Type;

export function compareRecords(expected: readonly RecordFields[], actual: readonly RecordFields[]) {
  return Effect.gen(function* () {
    const indexed = (rows: readonly RecordFields[]) =>
      Effect.gen(function* () {
        const records = new Map<string, RecordFields>();

        for (const row of rows) {
          if (records.has(row.objectID))
            return yield* new CaptureFailed({
              message: "A projection record has a missing or duplicate objectID.",
            });
          records.set(row.objectID, row);
        }

        return records;
      });

    const reference = yield* indexed(expected);
    const candidate = yield* indexed(actual);
    const fieldDifferences = new Map<string, number>();
    let comparedFields = 0;
    let missing = 0;
    let differences = 0;

    for (const [id, left] of reference) {
      const right = candidate.get(id);

      if (!right) {
        missing++;
        continue;
      }

      candidate.delete(id);

      for (const field of new Set([...Object.keys(left), ...Object.keys(right)])) {
        comparedFields++;

        if (
          !Object.hasOwn(left, field) ||
          !Object.hasOwn(right, field) ||
          !isDeepStrictEqual(left[field], right[field])
        ) {
          differences++;
          fieldDifferences.set(field, (fieldDifferences.get(field) ?? 0) + 1);
        }
      }
    }

    return {
      expected: expected.length,
      actual: actual.length,
      comparedFields,
      missing,
      unexpected: candidate.size,
      differences,
      fieldDifferences: Object.fromEntries(fieldDifferences),
    };
  });
}

export function projectCapture(data: typeof Capture.Type) {
  return Effect.gen(function* () {
    const yards = yield* Schema.decodeUnknownEffect(Schema.Array(Yard))(
      yield* unpack(data.raw.yards),
    );

    const vehicles = yield* Schema.decodeUnknownEffect(Schema.Array(Vehicle))(
      yield* unpack(data.raw.vehicles),
    );

    if (!vehicles.length || !data.projection.length)
      return yield* new CaptureFailed({
        message: "The capture needs raw vehicles and legacy projected records.",
      });
    const yardKey = (source: string, code: string) => JSON.stringify([source, code]);
    const byYard = new Map(yards.map((yard) => [yardKey(yard.source, yard.code), yard]));

    if (byYard.size !== yards.length)
      return yield* new CaptureFailed({
        message: "The raw yards contain a duplicate source and code.",
      });

    const actual = vehicles.map((v) =>
      projectVehicle(v, byYard.get(yardKey(v.source, v.location_code))),
    );

    return actual;
  });
}

export function judgeProjection(data: typeof Capture.Type) {
  return Effect.gen(function* () {
    const actual = yield* projectCapture(data);
    const comparison = yield* compareRecords(data.projection, actual);

    return { sources: new Set(actual.map((v) => v.source)).size, ...comparison };
  });
}
