import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { storeCrawlReport } from "../crawl-report-store.ts";
import { nativeBucket } from "../native-archive/bucket.ts";
import { conflict } from "../publication/source-policy.ts";
import { scheduledArmyDocument } from "../single-catalog/army-acquisition.ts";
import { ArmyAcquisitionDemand, armyAttemptId } from "../single-catalog/army-document.ts";
import { armyInstanceId, publishArmyDay } from "../single-catalog/army-publication.ts";
import { connectRequestDatabase } from "./database.ts";

export const armyDatabase = Effect.flatMap(
  Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", {
    stack: "junkyard-index-rewrite",
    stage: "parallel",
  }),
  connectRequestDatabase,
);

export const armyReceipts = Cloudflare.R2.Bucket.ref("CrawlReceipts", {
  stack: "junkyard-index-rewrite",
  stage: "parallel",
});

export class ArmyDaily extends Cloudflare.Workflow<ArmyDaily>()(
  "ArmyDaily",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* armyReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const reports = yield* Cloudflare.R2.Bucket.ref("CrawlReports", {
      stack: "junkyard-index-rewrite",
      stage: "parallel",
    });

    const reportBucket = yield* Cloudflare.R2.ReadWriteBucket(reports).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const archive = nativeBucket(bucket);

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

        if (demand.runId === armyAttemptId(demand.day))
          yield* step.do({
            name: "acquire-scheduled-catalog",
            retries: { limit: 2, delay: "15 seconds", backoff: "constant" },
            effect: scheduledArmyDocument(demand.day, archive, (report, attemptId) =>
              storeCrawlReport(reportBucket, report, attemptId).pipe(
                Effect.retry({ times: 2 }),
                Effect.map((status) => status === 201 || status === 204),
                Effect.catch(() => Effect.succeed(false)),
                Effect.tap((saved) =>
                  saved
                    ? Effect.void
                    : Effect.logError("Army dispatch report was not stored", {
                        reportId: report.id,
                        attemptId,
                      }),
                ),
              ),
            ).pipe(Effect.provide(database)),
          });

        // The catalog can exceed the Workflow payload limit. Only checkpoint its verified receipt.
        return yield* step.do({
          name: "publish-retained-catalog",
          retries: { limit: 3, delay: "15 seconds", backoff: "constant" },
          effect: publishArmyDay(demand, archive).pipe(Effect.provide(database)),
        });
      }).pipe(Effect.orDie);
  }),
) {}
