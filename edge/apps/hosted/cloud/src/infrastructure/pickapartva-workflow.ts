import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { type PickapartvaRelease, runPickapartvaRelease } from "../pickapartva/release.ts";
import { conflict } from "../publication/source-policy.ts";
import { connectRequestDatabase } from "./database.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };

export class PickapartvaDaily extends Cloudflare.Workflow<PickapartvaDaily>()(
  "PickapartvaDaily",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    const read = (key: string, limit: number) =>
      Effect.gen(function* () {
        const object = yield* bucket.get(key);

        if (!object || object.size < 1 || object.size > limit)
          return yield* conflict("Missing or oversized Virginia archive object at " + key);
        const bytes = yield* object.bytes();

        if (bytes.length !== object.size)
          return yield* conflict("Incomplete Virginia archive read at " + key);

        return bytes;
      }).pipe(Effect.provide(RuntimeContext.phantom));

    return (input: typeof PickapartvaRelease.Type) =>
      Effect.gen(function* () {
        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        return yield* step.do({
          name: "reconcile-accepted-run",
          timeout: "20 minutes",
          retries: { limit: 2, delay: "30 seconds", backoff: "exponential" },
          effect: runPickapartvaRelease(input, event.instanceId, read).pipe(
            Effect.provide(database),
          ),
        });
      }).pipe(Effect.orDie);
  }),
) {}
