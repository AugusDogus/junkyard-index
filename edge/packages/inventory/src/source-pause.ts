import { Schema } from "effect";
import { IngestionSource } from "./source.ts";

const PauseRoster = Schema.Array(IngestionSource).check(
  Schema.makeFilter((sources) => new Set(sources).size === sources.length),
);

export const SourcePauseCapture = Schema.Struct({
  capturedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  ownerPaused: PauseRoster,
  flagPaused: PauseRoster,
});

export const sourcePauseMaxAgeMs = 15 * 60_000;
