import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import {
  PULLNSAVE_ORDINARY_LIMIT,
  PullNSaveOrdinaryRelease,
  replayPullNSaveOrdinary,
} from "@junkyard-index/crawlers/pullnsave-ordinary";
import { Effect, Schema } from "effect";
import { publishPullNSaveCensus } from "../pullnsave/publication.ts";
import { connectRequestDatabase } from "./database.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };

export class PullNSaveDaily extends Cloudflare.Workflow<PullNSaveDaily>()(
  "PullNSaveDaily",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    return (input: typeof PullNSaveOrdinaryRelease.Type) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(PullNSaveOrdinaryRelease)(input, {
          onExcessProperty: "error",
        });

        const { day, runId, closureSha256 } = release;
        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== `pullnsave-${day}-${runId}`)
          return yield* Effect.fail(
            "Pull-N-Save Workflow ID must identify the accepted day and native run.",
          );
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        return yield* step.do({
          name: "verify-and-publish",
          effect: Effect.gen(function* () {
            const key = `archive/pullnsave/${day}/${runId}/ordinary/${closureSha256}.json`;
            const object = yield* bucket.get(key);

            if (!object || object.size < 1 || object.size > PULLNSAVE_ORDINARY_LIMIT)
              return yield* Effect.fail(
                "Missing or oversized closed Pull-N-Save ordinary archive.",
              );
            const bytes = yield* object.bytes();

            if (bytes.length !== object.size)
              return yield* Effect.fail("Pull-N-Save ordinary archive body is incomplete.");
            const approved = yield* replayPullNSaveOrdinary(release, bytes);

            return yield* publishPullNSaveCensus(approved, approved.ordinaryClock);
          }).pipe(Effect.provide(database), Effect.provide(RuntimeContext.phantom)),
        });
      }).pipe(Effect.orDie);
  }),
) {}
