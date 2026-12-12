import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { storeCrawlReport } from "../crawl-report-store.ts";
import { nativeBucket } from "../native-archive/bucket.ts";
import { conflict } from "../publication/source-policy.ts";
import { acquirePartsGalore } from "../partsgalore/acquisition.ts";
import { PartsGaloreDemand } from "../partsgalore/day.ts";
import { partsGalorePublication } from "../partsgalore/publication.ts";
import {
  openSourceCensus,
  stageSourceCensusPart,
  publishSourceCensus,
} from "../publication/source.ts";
import { connectRequestDatabase } from "./database.ts";

export const partsGaloreInstanceId = (day: string) => "partsgalore-native-" + day;

export const partsGaloreDatabase = Effect.flatMap(
  Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", {
    stack: "junkyard-index-rewrite",
    stage: "parallel",
  }),
  connectRequestDatabase,
);

const partsGaloreReceipts = Cloudflare.R2.Bucket.ref("CrawlReceipts", {
  stack: "junkyard-index-rewrite",
  stage: "parallel",
});

export class PartsGaloreDaily extends Cloudflare.Workflow<PartsGaloreDaily>()(
  "PartsGaloreDaily",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* partsGaloreReceipts).pipe(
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

    const database = yield* partsGaloreDatabase;

    return (input: typeof PartsGaloreDemand.Type) =>
      Effect.gen(function* () {
        const demand = yield* Schema.decodeUnknownEffect(PartsGaloreDemand)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== partsGaloreInstanceId(demand.day))
          return yield* conflict(
            "Parts Galore Workflow instance must identify the admitted UTC day.",
          );

        const step = yield* Cloudflare.Workflows.WorkflowStep;

        yield* step.do({
          name: "acquire-scheduled-catalog",
          retries: { limit: 2, delay: "15 seconds", backoff: "constant" },
          effect: acquirePartsGalore(demand, archive, (report, attemptId) =>
            storeCrawlReport(reportBucket, report, attemptId).pipe(
              Effect.retry({ times: 2 }),
              Effect.map((status) => status === 201 || status === 204),
              Effect.catch(() => Effect.succeed(false)),
              Effect.tap((saved) =>
                saved
                  ? Effect.void
                  : Effect.logError("Parts Galore dispatch report was not stored", {
                      reportId: report.id,
                      attemptId,
                    }),
              ),
            ),
          ).pipe(Effect.provide(database)),
        });

        const { manifest, parts, evidence } = yield* partsGalorePublication(demand, archive).pipe(
          Effect.provide(database),
        );

        const { source, day, runId, closureSha256 } = manifest;
        const id = { source, day, runId, closureSha256 };
        yield* step.do({
          name: "open",
          effect: openSourceCensus(manifest).pipe(Effect.provide(database)),
        });

        for (const part of parts)
          yield* step.do({
            name: "stage-" + part.ordinal,
            effect: stageSourceCensusPart(id, part).pipe(Effect.provide(database)),
          });

        const receipt = yield* step.do({
          name: "publish",
          effect: publishSourceCensus(id).pipe(Effect.provide(database)),
        });

        return { receipt, evidence };
      }).pipe(Effect.orDie);
  }),
) {}
