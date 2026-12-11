import { Schema } from "effect";

const positive = Schema.Int.check(Schema.isGreaterThan(0));

export const BristolAcceptedReceipt = Schema.Struct({
  source: Schema.Literal("alshned"),
  runId: Schema.NonEmptyString,
  sourceRunId: Schema.NonEmptyString,
  status: Schema.Literal("success"),
  acceptanceStatus: Schema.Literal("accepted"),
  publishedAt: positive,
  uniqueVehicles: positive,
});
