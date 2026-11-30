import { PublishedVehicle, VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { Effect, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { CaptureFailed } from "./private-capture.ts";

const nullableText = Schema.NullOr(Schema.String);

const identity = Schema.Struct({
  make: Schema.String,
  model: Schema.String,
  sourceMake: nullableText,
  sourceModel: nullableText,
  engine: nullableText,
  trim: nullableText,
  locationName: Schema.String,
});

const vehicle = Schema.Struct({
  source: Schema.Literal("alshned"),
  locationCode: Schema.Literal("bristol"),
  vin: Schema.NonEmptyString,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  sourceMake: Schema.optionalKey(nullableText),
  sourceModel: Schema.optionalKey(nullableText),
  engine: nullableText,
  trim: nullableText,
  locationName: Schema.String,
  locationCity: Schema.String,
  detailsUrl: nullableText,
});

const golden = Schema.Struct({
  indexVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(12)),
  decodes: Schema.Array(
    Schema.Struct({ pattern: Schema.NonEmptyString, data: Schema.NullOr(VinDecode) }),
  ),
  records: Schema.NonEmptyArray(
    Schema.Struct({ input: vehicle, pattern: nullableText, expected: identity }),
  ),
});

await Effect.runPromise(
  Effect.gen(function* () {
    const path = process.argv[2];

    if (!path)
      return yield* new CaptureFailed({
        message: "Pass the pinned Bristol publication identity capture.",
      });

    const raw = yield* Effect.tryPromise({
      try: () => Bun.file(path).text(),
      catch: () =>
        new CaptureFailed({ message: "Could not read the private Bristol identity capture." }),
    });

    const { indexVersion, decodes, records } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(golden),
    )(raw).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "Invalid private Bristol identity capture. Regenerate the pinned golden master.",
          }),
      ),
    );

    const byPattern = new Map(decodes.map((row) => [row.pattern, row.data]));

    if (
      byPattern.size !== decodes.length ||
      new Set(records.map((row) => row.input.vin)).size !== records.length
    )
      return yield* new CaptureFailed({
        message: "Duplicate VIN or decode entry in the private Bristol identity capture.",
      });

    for (const { input, pattern, expected } of records) {
      const actual = PublishedVehicle.resolve(input, {
        indexVersion,
        storedSourceMake: null,
        decodes: byPattern,
      });

      if (
        PublishedVehicle.pattern(input.vin, input.year) !== pattern ||
        !isDeepStrictEqual(actual, expected)
      )
        return yield* new CaptureFailed({
          message:
            "Bristol VIN pattern or published identity differs from the pinned production output.",
        });
    }

    yield* Effect.logInfo("Bristol production publication identities matched", {
      vehicles: records.length,
      patterns: decodes.length,
      fieldsPerVehicle: Object.keys(identity.fields).length,
    });
  }),
);
