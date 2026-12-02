import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { PypDailyError } from "@junkyard-index/crawlers/pyp-daily";
import { type PypArchiveStore, type PypReplay, replayPypArchive } from "../pyp/archive.ts";
import { pypReceipts } from "./pyp-receipts.ts";

export class PypDaily extends Cloudflare.Workflow<PypDaily>()(
  "PypDaily",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* pypReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const store: PypArchiveStore = {
      read: (key, maxBytes) =>
        Effect.gen(function* () {
          const object = yield* bucket.get(key);

          if (!object || object.size < 1 || object.size > maxBytes)
            return yield* Effect.fail("Missing or oversized object.");
          const bytes = yield* object.bytes();

          if (bytes.byteLength !== object.size) return yield* Effect.fail("Truncated object.");

          return bytes;
        }).pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.mapError(
            () =>
              new PypDailyError({
                message:
                  "Missing, oversized or incomplete PYP object at " +
                  key +
                  ". Restore the pinned bytes.",
              }),
          ),
        ),
      create: (key, body) =>
        bucket.put(key, body, { onlyIf: { etagDoesNotMatch: "*" } }).pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.map((created) => created !== null),
          Effect.mapError(
            () =>
              new PypDailyError({
                message: "Could not create PYP object at " + key + ". Retry the same source run.",
              }),
          ),
        ),
    };

    return (input: typeof PypReplay.Type) =>
      Effect.gen(function* () {
        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        return yield* replayPypArchive(input, event.instanceId, store, (name, effect) =>
          step.do({ name, effect, retries: { limit: 3, delay: "5 seconds", backoff: "constant" } }),
        );
      }).pipe(Effect.orDie);
  }),
) {}
