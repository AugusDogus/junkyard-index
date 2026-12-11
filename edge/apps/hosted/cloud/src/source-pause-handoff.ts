import type { IngestionSource } from "@junkyard-index/inventory/source";
import type { SourcePauseCapture } from "@junkyard-index/inventory/source-pause";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  activePauseSources,
  checkSourcePauseFreshness,
  effectivePauses,
  readSourcePauseState,
  SourcePauseUnavailable,
} from "./source-pause.ts";

export type SourcePauseCommand =
  | { kind: "take-over"; expectedCapture: number }
  | { kind: "restore-incumbent"; capture: typeof SourcePauseCapture.Type }
  | { kind: "set"; source: IngestionSource; paused: boolean };

export const changeSourcePauseAuthority = (now: number, command: SourcePauseCommand) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql.withTransaction(
      Effect.gen(function* () {
        const state = yield* readSourcePauseState(true);
        const current = effectivePauses(state);

        if (command.kind === "take-over") {
          yield* checkSourcePauseFreshness(now, state.capturedAt);

          if (state.authority !== "incumbent" || state.capturedAt !== command.expectedCapture)
            return yield* new SourcePauseUnavailable({
              message:
                "Source pause authority or capture changed. Read back the latest verified incumbent controls.",
            });

          yield* sql`UPDATE inventory.source_pause SET authority='native',
            owner_paused=${JSON.stringify([...current].sort())}::jsonb, flag_paused='[]'::jsonb WHERE singleton`;

          return;
        }

        if (state.authority !== "native")
          return yield* new SourcePauseUnavailable({
            message:
              "The incumbent owns source pause controls. Make the change there or complete the handoff.",
          });

        if (command.kind === "restore-incumbent") {
          const capture = command.capture;
          yield* checkSourcePauseFreshness(now, capture.capturedAt);
          const incumbent = effectivePauses(capture);

          if (
            current.size !== incumbent.size ||
            [...current].some((source) => !incumbent.has(source))
          )
            return yield* new SourcePauseUnavailable({
              message:
                "Incumbent and native pauses differ. Reconcile both rosters before restoring incumbent authority.",
            });

          yield* sql`UPDATE inventory.source_pause SET authority='incumbent',captured_at=${capture.capturedAt},
            owner_paused=${JSON.stringify([...capture.ownerPaused].sort())}::jsonb,
            flag_paused=${JSON.stringify([...capture.flagPaused].sort())}::jsonb WHERE singleton`;

          return;
        }

        if (!activePauseSources.has(command.source))
          return yield* new SourcePauseUnavailable({
            message: "Source is retired. Choose an active ingestion source.",
          });

        if (command.paused) current.add(command.source);
        else current.delete(command.source);

        yield* sql`UPDATE inventory.source_pause SET captured_at=${now},
          owner_paused=${JSON.stringify([...current].sort())}::jsonb WHERE singleton`;
      }),
    );
  });
