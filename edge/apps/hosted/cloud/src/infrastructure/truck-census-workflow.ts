import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { InvalidTruckCensus, TruckRelease } from "@junkyard-index/crawlers/heavytruckparts-archive";
import { Effect, Schema } from "effect";
import { prepareTruckPublication } from "../heavytruckparts/publication.ts";
import {
  openSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { connectRequestDatabase } from "./database.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };

export class TruckCensusWorkflow extends Cloudflare.Workflow<TruckCensusWorkflow>()(
  "TruckCensusWorkflow",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    return (input: typeof TruckRelease.Type) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(TruckRelease)(input, {
          onExcessProperty: "error",
        });

        const { source, day, runId, closureSha256 } = release;
        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== source + "-" + day + "-" + runId)
          return yield* Effect.fail(
            "Truck Workflow instance does not identify the approved source run.",
          );

        const step = yield* Cloudflare.Workflows.WorkflowStep;
        const prefix = "archive/" + source + "/" + day + "/" + runId + "/";

        const read = (path: string, maximumBytes: number) =>
          Effect.gen(function* () {
            const object = yield* bucket.get(prefix + path);

            if (!object || object.size < 1 || object.size > maximumBytes)
              return yield* Effect.fail("Approved truck archive object is missing or oversized.");
            const bytes = yield* object.bytes();

            if (bytes.length !== object.size)
              return yield* Effect.fail("Truck archive read ended early.");

            return bytes;
          }).pipe(
            Effect.provide(RuntimeContext.phantom),
            Effect.mapError(
              () =>
                new InvalidTruckCensus({
                  message: "Unable to read the approved truck archive object.",
                }),
            ),
          );

        return yield* step.do({
          name: "verify and publish census",
          effect: Effect.gen(function* () {
            const manifest = yield* read(closureSha256 + ".json", 512 * 1024);

            const { parts, plan } = yield* prepareTruckPublication(
              release,
              manifest,
              (sha256, maximumBytes) => read("bodies/" + sha256, maximumBytes),
            );

            const existing = yield* readSourceCensusPlan(release);

            const priorAccepted =
              existing?.priorAccepted ?? (yield* scopedSourcePrior(source, plan.yards));

            yield* openSourceCensus({ ...plan, priorAccepted });

            for (const part of parts) yield* stageSourceCensusPart(release, part);

            return yield* publishSourceCensus(release);
          }).pipe(Effect.provide(database)),
        });
      }).pipe(Effect.orDie);
  }),
) {}
