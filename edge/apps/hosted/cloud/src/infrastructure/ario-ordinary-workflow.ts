import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import {
  ArioOrdinaryRelease,
  arioOrdinaryPrefix,
  InvalidArioOrdinary,
  replayArioOrdinary,
} from "@junkyard-index/crawlers/autorecycler-ordinary";
import { Effect, Schema } from "effect";
import {
  arioPublicationIdentity,
  prepareArioOrdinaryPublication,
} from "../autorecycler/ordinary-publication.ts";
import {
  openSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { connectRequestDatabase } from "./database.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };

export class ArioOrdinaryDaily extends Cloudflare.Workflow<ArioOrdinaryDaily>()(
  "ArioOrdinaryDaily",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadBucket(
      yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared),
    ).pipe(Effect.provide(Cloudflare.R2.ReadBucketBinding));

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    return (input: ArioOrdinaryRelease) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(ArioOrdinaryRelease)(input, {
          onExcessProperty: "error",
        });

        const id = arioPublicationIdentity(release);
        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== `ario-${id.day}-${id.runId}`)
          return yield* new InvalidArioOrdinary({
            message: "Ario Workflow identity differs from the sealed run.",
          });

        const prefix = arioOrdinaryPrefix(release);

        const read = (suffix: string, limit: number) =>
          Effect.gen(function* () {
            const object = yield* bucket.get(prefix + suffix);

            if (!object || object.size === 0 || object.size > limit)
              return yield* new InvalidArioOrdinary({
                message: "Ario archive lacks a bounded private object.",
              });

            const bytes = yield* object.bytes();

            if (bytes.length !== object.size)
              return yield* new InvalidArioOrdinary({
                message: "Ario object differs from its stored length.",
              });

            return bytes;
          }).pipe(
            Effect.mapError((cause) => new InvalidArioOrdinary({ message: cause.message })),
            Effect.provide(RuntimeContext.phantom),
          );

        const replay = yield* replayArioOrdinary(
          release,
          yield* read("manifest/" + release.manifest, 16 * 1024),
          (digest) => read("checkpoint/" + digest, 16 * 1024 * 1024),
        );

        const steps = yield* Cloudflare.Workflows.WorkflowStep;

        const existing = yield* steps.do({
          name: "sealed-plan",
          effect: readSourceCensusPlan(id).pipe(Effect.provide(database)),
        });

        // Clockless archives can still return a previously committed receipt.
        if (!existing || replay.oracle.commitStartedAt !== undefined) {
          const { plan, parts } = yield* prepareArioOrdinaryPublication(release, replay).pipe(
            Effect.provide(database),
          );

          // A resumed instance uses the originally sealed plan when the source baseline advanced.
          yield* steps.do({
            name: "open",
            effect: openSourceCensus(existing ?? plan).pipe(Effect.provide(database)),
          });

          for (const part of parts)
            yield* steps.do({
              name: "stage-" + part.ordinal,
              effect: stageSourceCensusPart(id, part).pipe(Effect.provide(database)),
            });
        }

        const published = yield* steps.do({
          name: "publish",
          effect: publishSourceCensus(id).pipe(Effect.provide(database)),
        });

        return {
          ...published,
          physicalAttempts: replay.attempts,
          rateLimited: replay.rateLimited,
          http429Responses: replay.http429Responses,
        };
      }).pipe(Effect.orDie);
  }),
) {}
