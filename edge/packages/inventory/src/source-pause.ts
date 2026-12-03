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

export const OwnerPauseCapture = Schema.Struct({
  capturedAt: SourcePauseCapture.fields.capturedAt,
  controls: Schema.Array(
    Schema.Struct({
      source: IngestionSource,
      ingestion: Schema.Literals(["running", "paused"]),
    }),
  ).check(
    Schema.makeFilter((rows) => new Set(rows.map(({ source }) => source)).size === rows.length),
  ),
});

export const ownerPauseQuery = `SELECT json_object('capturedAt', CAST(unixepoch('subsec')*1000 AS INTEGER), 'controls',
  (SELECT json_group_array(json_object('source', source, 'ingestion', ingestion)) FROM source_control))`;

export const ownerPausedSources = (capture: typeof OwnerPauseCapture.Type) =>
  capture.controls.flatMap(({ source, ingestion }) => (ingestion === "paused" ? [source] : []));
