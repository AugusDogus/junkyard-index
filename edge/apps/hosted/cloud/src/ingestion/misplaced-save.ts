import { Clock, Effect } from "effect";
import { sendOpsWebhook } from "../telemetry/ops-webhook.ts";
import { alertOnce } from "./alert-once.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import type { ReportMisplacedSave } from "./remote-save.ts";

/** At most one alert a day. It cannot fail or hold up the save. */
export const reportMisplacedSave =
  (bucket: HandoffBucket, send = sendOpsWebhook): ReportMisplacedSave =>
  (source, problem) =>
    Effect.gen(function* () {
      const day = new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10);
      const data = { day, source, problem };

      yield* alertOnce(
        bucket,
        `alerts/save-misplaced/v1/${day}.json`,
        JSON.stringify(data),
        send({ event: "ingestion.save_misplaced", key: day, data }),
      );
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not report a save away from the database", cause),
      ),
    );
