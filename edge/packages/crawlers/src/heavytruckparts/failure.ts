import { Effect, Schema } from "effect";

export class InvalidTruckCensus extends Schema.TaggedError<InvalidTruckCensus>()(
  "InvalidTruckCensus",
  { message: Schema.String },
) {}

export function checkTruckCensus<A>(parse: () => A) {
  return Effect.try({
    try: parse,
    catch: (cause) =>
      new InvalidTruckCensus({ message: cause instanceof Error ? cause.message : String(cause) }),
  });
}
