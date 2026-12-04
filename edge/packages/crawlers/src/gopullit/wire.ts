import { Schema } from "effect";

const GopullitGalleryImageSchema = Schema.Struct({
  thumbnail: Schema.optionalKey(Schema.NullOr(Schema.String)),
  full: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const GopullitInventoryRecordSchema = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  created_at: Schema.String,
  gallery: Schema.optionalKey(Schema.Array(GopullitGalleryImageSchema)),
  location: Schema.optionalKey(Schema.NullOr(Schema.String)),
  make: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  vin: Schema.optionalKey(Schema.NullOr(Schema.String)),
  yardCity: Schema.optionalKey(Schema.NullOr(Schema.String)),
  yardDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
  yardState: Schema.optionalKey(Schema.NullOr(Schema.String)),
  year: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type GopullitInventoryRecord = typeof GopullitInventoryRecordSchema.Type;

export const GopullitInventoryPageSchema = Schema.Array(GopullitInventoryRecordSchema);

export class GoPullItArchiveError extends Schema.TaggedError<GoPullItArchiveError>()(
  "GoPullItArchiveError",
  { message: Schema.String },
) {}
