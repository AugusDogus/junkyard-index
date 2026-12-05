import {
  LittletonRelease,
  InvalidLittletonCensus,
  littletonManifestKey,
  maxLittletonManifestBytes,
} from "@junkyard-index/crawlers/littleton-archive";
import { prepareLittletonPublication } from "../model-census/littleton.ts";
import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import {
  maxModelManifestBytes,
  DirectModelRelease,
  InvalidModelCensus,
  modelManifestKey,
} from "@junkyard-index/crawlers/model-census-ordinary";
import { Effect, Schema } from "effect";
import { prepareModelPublication } from "../model-census/publication.ts";
import {
  openSourceCensus,
  previousSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { AlsautoRelease, readAlsautoPublication } from "../alsauto/ordinary.ts";
import { connectRequestDatabase } from "./database.ts";

const archiveRelease = Schema.Union([
  DirectModelRelease,
  AlsautoRelease,
  Schema.Struct({ source: Schema.Literal("littleton"), ...LittletonRelease.fields }),
]);

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };
const invalid = (message: string) => new InvalidModelCensus({ message });

export class ModelCensusDaily extends Cloudflare.Workflow<ModelCensusDaily>()(
  "ModelCensusDaily",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    return (input: typeof archiveRelease.Type) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(archiveRelease)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== `${release.source}-${release.day}-${release.candidateRunId}`)
          return yield* invalid(
            "Model census Workflow instance must identify its sealed day and candidate run.",
          );

        const step = yield* Cloudflare.Workflows.WorkflowStep;

        const id = {
          source: release.source,
          day: release.day,
          runId: release.candidateRunId,
          closureSha256: release.manifestSha256,
        };

        const prior = yield* step.do({
          name: "previous-accepted",
          effect: Effect.gen(function* () {
            const existing = yield* readSourceCensusPlan(id);

            if (existing) return { kind: "retry" as const, accepted: existing.priorAccepted };
            const previous = yield* previousSourceCensus(id.source);

            return {
              kind: "first" as const,
              accepted: previous.accepted,
              publishedAt: previous.publishedAt,
              runId: previous.runId,
            };
          }).pipe(Effect.provide(database)),
        });

        const { manifest, parts, evidence, previousPublishedAt } = yield* Effect.gen(function* () {
          if (release.source === "alsauto" || release.source === "littleton") {
            const read = (key: string, maxBytes: number) =>
              Effect.gen(function* () {
                const object = yield* bucket.get(key);

                if (!object || object.size < 1 || object.size > maxBytes)
                  return yield* invalid("The source archive is missing or outside its byte limit.");
                const bytes = yield* object.bytes();

                if (bytes.length !== object.size)
                  return yield* invalid("The source archive length differs from its R2 metadata.");

                return bytes;
              }).pipe(Effect.provide(RuntimeContext.phantom));

            if (release.source === "alsauto")
              return yield* readAlsautoPublication(release, prior, read);
            const { source: _source, ...pointer } = release;
            const bytes = yield* read(littletonManifestKey(pointer), maxLittletonManifestBytes);

            const prepared = yield* prepareLittletonPublication(
              prior.accepted,
              pointer,
              bytes,
              (key, size) =>
                read(key, size).pipe(
                  Effect.mapError(
                    (cause) => new InvalidLittletonCensus({ message: cause.message }),
                  ),
                ),
            );

            const previous = prepared.manifest.priorPublication;

            if (
              prior.kind === "first" &&
              prior.runId !== previous.sourceRun &&
              prior.runId !== previous.candidateRun
            )
              return yield* invalid(
                "Littleton's private baseline belongs to another original run.",
              );

            return prepared;
          }

          const object = yield* bucket.get(modelManifestKey(release));

          if (!object || object.size < 1 || object.size > maxModelManifestBytes)
            return yield* invalid(
              "Model census archive lacks its sealed legacy publication manifest.",
            );
          const bytes = yield* object.bytes();

          if (bytes.length !== object.size)
            return yield* invalid("Model census manifest length differs from R2 metadata.");

          return yield* prepareModelPublication(prior.accepted, release, bytes, (key, size) =>
            Effect.gen(function* () {
              const body = yield* bucket.get(key);

              if (!body || body.size !== size)
                return yield* invalid(
                  "Model census R2 archive lacks an ordinary response of the sealed length.",
                );

              return yield* body.bytes();
            }).pipe(
              Effect.mapError((cause) => invalid("Read ordinary model response: " + cause.message)),
              Effect.provide(RuntimeContext.phantom),
            ),
          );
        }).pipe(Effect.provide(RuntimeContext.phantom));

        if (prior.kind === "first" && prior.publishedAt !== previousPublishedAt)
          return yield* invalid(
            "Model census candidate baseline publication time differs from the sealed legacy predecessor.",
          );

        yield* step.do({
          name: "open",
          effect: openSourceCensus(manifest).pipe(Effect.provide(database)),
        });

        for (const part of parts)
          yield* step.do({
            name: "stage-" + part.ordinal,
            effect: stageSourceCensusPart(id, part).pipe(Effect.provide(database)),
          });

        const published = yield* step.do({
          name: "publish",
          effect: publishSourceCensus(id).pipe(Effect.provide(database)),
        });

        return { ...published, evidence };
      }).pipe(Effect.orDie);
  }),
) {}
