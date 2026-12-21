import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";

const values = Schema.Array(Schema.NonEmptyString);
const optionalValues = values.pipe(Schema.withDecodingDefault(Effect.succeed([])));

/** Complete selectable values from the published inventory, independent of result pagination. */
export const SearchFilterOptions = Schema.Struct({
  makes: values,
  colors: values,
  states: values,
  yards: values,
  sources: Schema.Array(IngestionSource),
  drivetrains: optionalValues,
  transmissions: optionalValues,
  engines: optionalValues,
  trims: optionalValues,
});

export type SearchFilterOptions = typeof SearchFilterOptions.Type;
