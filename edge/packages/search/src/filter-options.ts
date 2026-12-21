import { IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";

const values = Schema.Array(Schema.NonEmptyString);

/** Complete selectable values from the published inventory, independent of result pagination. */
export const SearchFilterOptions = Schema.Struct({
  makes: values,
  colors: values,
  states: values,
  yards: values,
  sources: Schema.Array(IngestionSource),
  drivetrains: values,
  transmissions: values,
  engines: values,
  trims: values,
});

export type SearchFilterOptions = typeof SearchFilterOptions.Type;
