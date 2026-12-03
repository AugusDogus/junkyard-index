import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Schema } from "effect";
import { nativeReadBucket } from "../native-archive/bucket.ts";
import { partsGaloreEnrollment, PartsGaloreDemand } from "../partsgalore/day.ts";
import { readPartsGalore } from "../partsgalore/reader.ts";
import { partsGalorePublication } from "../partsgalore/publication.ts";
import { conflict } from "../publication/source-policy.ts";
import {
  openSourceCensus,
  publishSourceCensus,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { connectRequestDatabase } from "./database.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };

const instanceId = (demand: typeof PartsGaloreDemand.Type) =>
  `partsgalore-${demand.day}-${demand.runId}`;

const runtime = Effect.gen(function* () {
  const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

  const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
    Effect.provide(Cloudflare.R2.ReadBucketBinding),
  );

  const database = yield* connectRequestDatabase(
    yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
  );

  return { archive: nativeReadBucket(bucket), database };
});

export class PartsGaloreDaily extends Cloudflare.Workflow<PartsGaloreDaily>()(
  "PartsGaloreDaily",
  Effect.gen(function* () {
    const { archive, database } = yield* runtime;

    return (input: typeof PartsGaloreDemand.Type) =>
      Effect.gen(function* () {
        const demand = yield* Schema.decodeUnknownEffect(PartsGaloreDemand)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== instanceId(demand))
          return yield* conflict(
            "Parts Galore Workflow instance must identify its enrolled day and run.",
          );

        const step = yield* Cloudflare.Workflows.WorkflowStep;

        const { manifest, parts } = yield* partsGalorePublication(demand, archive).pipe(
          Effect.provide(database),
        );

        const { source, day, runId, closureSha256 } = manifest;
        const identity = { source, day, runId, closureSha256 };
        yield* step.do({
          name: "open",
          effect: openSourceCensus(manifest).pipe(Effect.provide(database)),
        });

        for (const part of parts)
          yield* step.do({
            name: "stage-" + part.ordinal,
            effect: stageSourceCensusPart(identity, part).pipe(Effect.provide(database)),
          });

        return yield* step.do({
          name: "publish",
          effect: publishSourceCensus(identity).pipe(Effect.provide(database)),
        });
      }).pipe(Effect.orDie);
  }),
) {}

export const partsGaloreSchedule = Config.Boolean("PARTSGALORE_NATIVE_SCHEDULE").pipe(
  Config.withDefault(false),
);

export const schedulePartsGalore = Effect.gen(function* () {
  const { archive, database } = yield* runtime;
  const workflow = yield* PartsGaloreDaily;

  const poll = Effect.gen(function* () {
    const now = Date.now();
    const days = [now - 86_400_000, now].map((ms) => new Date(ms).toISOString().slice(0, 10));

    for (const day of days) {
      const enrollment = yield* partsGaloreEnrollment(day);

      if (!enrollment || !(yield* readPartsGalore(enrollment, archive))) continue;
      const demand = { day, runId: enrollment.runId };
      const id = instanceId(demand);

      yield* workflow
        .create({
          id,
          params: demand,
          retention: { successRetention: "7 days", errorRetention: "14 days" },
        })
        .pipe(
          Effect.catchCause(() =>
            workflow.get(id).pipe(Effect.tap((instance) => instance.status())),
          ),
        );
    }
  });

  yield* Cloudflare.Workers.cron("17,47 * * * *", () =>
    poll.pipe(
      Effect.provide(database),
      Effect.provide(RuntimeContext.phantom),
      Effect.catchCause(() => Effect.logWarning("Parts Galore native publication poll held.")),
    ),
  );
}).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive));
