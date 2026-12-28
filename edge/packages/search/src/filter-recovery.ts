import { Schema } from "effect";

export const FilterRecoveryKind = Schema.Literals([
  "radius",
  "arrivalWindow",
  "year",
  "yards",
  "states",
  "sources",
  "colors",
  "trims",
  "engines",
  "transmissions",
  "drivetrains",
  "makes",
  "all",
]);

export type FilterRecoveryKind = typeof FilterRecoveryKind.Type;

export const FilterRecovery = Schema.Struct({
  kind: FilterRecoveryKind,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
  /** Present when the year constraint came from the search text (e.g. "2024 camry" -> "camry"). */
  clearedQuery: Schema.optionalKey(Schema.String),
});

export type FilterRecovery = typeof FilterRecovery.Type;
