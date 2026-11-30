import { CarCount } from "@junkyard-index/inventory/car-catalog";
import { Schema } from "effect";

export const CarCatalogCapture = Schema.Struct({
  capturedAt: Schema.Int,
  checkpoint: Schema.Int,
  counts: Schema.NonEmptyArray(CarCount),
  publications: Schema.NonEmptyArray(
    Schema.Struct({ source: Schema.NonEmptyString, publishedAt: Schema.NullOr(Schema.Int) }),
  ),
  ownerHidden: Schema.Array(Schema.NonEmptyString),
});
