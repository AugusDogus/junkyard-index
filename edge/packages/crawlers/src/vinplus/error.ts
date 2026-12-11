import { Schema } from "effect";

export class VinplusRejected extends Schema.TaggedError<VinplusRejected>()("VinplusRejected", {
  message: Schema.String,
  retryable: Schema.Boolean,
}) {}

export const VINPLUS_NOT_PUBLISHED = "prior accepted VinPlus inventory is preserved";
