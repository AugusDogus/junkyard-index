import { activeIngestionSources, type IngestionSource } from "@junkyard-index/inventory/source";
import { SourcePauseCapture, sourcePauseMaxAgeMs } from "@junkyard-index/inventory/source-pause";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export class SourcePauseUnavailable extends Schema.TaggedError<SourcePauseUnavailable>()(
  "SourcePauseUnavailable",
  { message: Schema.String },
) {}

const unavailable = () =>
  new SourcePauseUnavailable({
    message: "Source pause controls could not be read. Refresh the verified source pause capture.",
  });

export function checkSourcePauseFreshness(now: number, capturedAt: number) {
  return capturedAt <= now && now - capturedAt < sourcePauseMaxAgeMs
    ? Effect.void
    : Effect.fail(unavailable());
}

export const activePauseSources = new Set<IngestionSource>(activeIngestionSources);

const SourcePauseState = Schema.Struct({
  ...SourcePauseCapture.fields,
  authority: Schema.Literals(["incumbent", "native"]),
});

export const effectivePauses = (capture: typeof SourcePauseCapture.Type) =>
  new Set([...capture.ownerPaused, ...capture.flagPaused]);

export const readSourcePauseState = (lock: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [state] = yield* Schema.decodeUnknownEffect(Schema.Tuple([SourcePauseState]))(
      yield* sql`SELECT captured_at::float8 AS "capturedAt", owner_paused AS "ownerPaused",
        flag_paused AS "flagPaused", authority FROM inventory.source_pause WHERE singleton
        ${lock ? sql.literal("FOR UPDATE") : sql.literal("")}`,
    );

    return state;
  });

export const readPausedSources = (now: number) =>
  Effect.gen(function* () {
    const capture = yield* readSourcePauseState(false);

    if (capture.authority === "incumbent")
      yield* checkSourcePauseFreshness(now, capture.capturedAt);

    return effectivePauses(capture);
  }).pipe(Effect.mapError(unavailable));

export const requireRunnableSource = (source: IngestionSource, now: number) =>
  Effect.gen(function* () {
    const paused = yield* readPausedSources(now);

    if (!activePauseSources.has(source) || paused.has(source))
      return yield* new SourcePauseUnavailable({
        message: `New ingestion for ${source} is paused or retired. Check the source controls before retrying.`,
      });
  });

export const storeSourcePause = (now: number, capture: typeof SourcePauseCapture.Type) =>
  Effect.gen(function* () {
    yield* checkSourcePauseFreshness(now, capture.capturedAt);
    const sql = yield* SqlClient.SqlClient;
    const ownerPaused = JSON.stringify([...capture.ownerPaused].sort());
    const flagPaused = JSON.stringify([...capture.flagPaused].sort());

    const rows = yield* sql`INSERT INTO inventory.source_pause
      (singleton,captured_at,owner_paused,flag_paused)
      VALUES (true,${capture.capturedAt},${ownerPaused}::jsonb,${flagPaused}::jsonb)
      ON CONFLICT (singleton) DO UPDATE SET
        captured_at=EXCLUDED.captured_at, owner_paused=EXCLUDED.owner_paused, flag_paused=EXCLUDED.flag_paused
      WHERE inventory.source_pause.authority = 'incumbent'
        AND (inventory.source_pause.captured_at < EXCLUDED.captured_at
        OR (inventory.source_pause.captured_at = EXCLUDED.captured_at
          AND inventory.source_pause.owner_paused = EXCLUDED.owner_paused
          AND inventory.source_pause.flag_paused = EXCLUDED.flag_paused))
      RETURNING singleton`;

    if (rows.length === 1) return "stored" as const;

    const state = yield* readSourcePauseState(false);

    if (state.authority === "native") return "native-authority" as const;

    return yield* new SourcePauseUnavailable({
      message:
        "A newer or conflicting source pause capture is already stored. Recapture source controls.",
    });
  });
