import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { nativeBucketReader } from "../native-archive/bucket.ts";
import { conflict } from "../publication/source-policy.ts";
import { ArmyAcquisitionDemand } from "../single-catalog/army-document.ts";
import { armyInstanceId, publishArmyDay } from "../single-catalog/army-publication.ts";
import { connectRequestDatabase } from "./database.ts";

export const armyDatabase = Effect.flatMap(
  Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", {
    stack: "junkyard-index-rewrite",
    stage: "parallel",
  }),
  connectRequestDatabase,
);

export class ArmyDaily extends Cloudflare.Workflow<ArmyDaily>()(
  "ArmyDaily",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", {
      stack: "junkyard-index-rewrite",
      stage: "parallel",
    });

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* armyDatabase;

    return (input: ArmyAcquisitionDemand) =>
      Effect.gen(function* () {
        const demand = yield* Schema.decodeUnknownEffect(ArmyAcquisitionDemand)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== armyInstanceId(demand.day))
          return yield* conflict("Army Workflow instance must identify the admitted UTC day.");

        const step = yield* Cloudflare.Workflows.WorkflowStep;

        // The catalog can exceed the Workflow payload limit. Only checkpoint its verified receipt.
        return yield* step.do({
          name: "publish-retained-catalog",
          retries: { limit: 3, delay: "15 seconds", backoff: "constant" },
          effect: publishArmyDay(demand, nativeBucketReader(bucket)).pipe(Effect.provide(database)),
        });
      }).pipe(Effect.orDie);
  }),
) {}
