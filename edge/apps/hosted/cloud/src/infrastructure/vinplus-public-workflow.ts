import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import {
  InvalidPublicVinplusCensus,
  PublicVinplusRelease,
} from "@junkyard-index/crawlers/vinplus-public-archive";
import { Effect, Schema } from "effect";
import { preparePublicVinplusPublication } from "../vinplus-public/publication.ts";
import {
  openSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { connectRequestDatabase } from "./database.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };

export class PublicVinplusWorkflow extends Cloudflare.Workflow<PublicVinplusWorkflow>()(
  "PublicVinplusWorkflow",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    return (input: typeof PublicVinplusRelease.Type) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(PublicVinplusRelease)(input, {
          onExcessProperty: "error",
        });

        const { source, day, runId, closureSha256 } = release;
        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== source + "-" + day + "-" + runId)
          return yield* Effect.fail(
            "Public VinPlus Workflow instance does not identify the approved source run.",
          );

        const step = yield* Cloudflare.Workflows.WorkflowStep;
        const prefix = "archive/" + source + "/" + day + "/" + runId + "/";

        const read = (path: string, maximumBytes: number) =>
          Effect.gen(function* () {
            const object = yield* bucket.get(prefix + path);

            if (!object || object.size < 1 || object.size > maximumBytes)
              return yield* Effect.fail(
                "Approved public VinPlus archive object is missing or oversized.",
              );
            const bytes = yield* object.bytes();

            if (bytes.length !== object.size)
              return yield* Effect.fail("Public VinPlus archive read ended early.");

            return bytes;
          }).pipe(
            Effect.provide(RuntimeContext.phantom),
            Effect.mapError(
              () =>
                new InvalidPublicVinplusCensus({
                  message: "Unable to read the approved public VinPlus archive object.",
                }),
            ),
          );

        return yield* step.do({
          name: "verify and publish census",
          effect: Effect.gen(function* () {
            const manifest = yield* read(closureSha256 + ".json", 4 * 1024 * 1024);

            const { parts, plan } = yield* preparePublicVinplusPublication(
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
