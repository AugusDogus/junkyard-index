import { Schema } from "effect";

const CarPath = Schema.String.check(
  Schema.isPattern(/^\/cars\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?$/u),
);

export const CarSitemap = Schema.Struct({
  paths: Schema.Array(CarPath),
  published: Schema.NullOr(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 })),
  ),
});
