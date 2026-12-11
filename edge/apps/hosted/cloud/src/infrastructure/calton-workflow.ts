import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import {
  CALTON_MAX_MANIFEST_BYTES,
  CaltonOrdinaryRelease,
  InvalidCaltonArchive,
  caltonManifestKey,
} from "@junkyard-index/crawlers/calton-ordinary";
import { Effect, Schema } from "effect";
import { caltonPublicationIdentity, prepareCaltonPublication } from "../calton/publication.ts";
import {
  openSourceCensus,
  previousSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { connectRequestDatabase } from "./database.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };
const invalid = (message: string) => new InvalidCaltonArchive({ message });

export class CaltonDaily extends Cloudflare.Workflow<CaltonDaily>()(
  "CaltonDaily",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    return (input: CaltonOrdinaryRelease) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(CaltonOrdinaryRelease)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== `calton-${release.day}-${release.candidateRunId}`)
          return yield* invalid(
            "Calton Workflow instance must identify its sealed day and candidate run.",
          );

        const step = yield* Cloudflare.Workflows.WorkflowStep;
        const id = caltonPublicationIdentity(release);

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
            };
          }).pipe(Effect.provide(database)),
        });

        const { manifest, parts, evidence, previousPublishedAt } = yield* Effect.gen(function* () {
          const object = yield* bucket.get(caltonManifestKey(release));

          if (!object || object.size < 1 || object.size > CALTON_MAX_MANIFEST_BYTES)
            return yield* invalid("Calton archive lacks its sealed legacy publication manifest.");
          const bytes = yield* object.bytes();

          if (bytes.length !== object.size)
            return yield* invalid("Calton manifest length differs from R2 metadata.");

          return yield* prepareCaltonPublication(prior.accepted, release, bytes, (key, size) =>
            Effect.gen(function* () {
              const body = yield* bucket.get(key);

              if (!body || body.size !== size)
                return yield* invalid(
                  "Calton R2 archive lacks an ordinary response of the sealed length.",
                );

              return yield* body.bytes();
            }).pipe(
              Effect.mapError((cause) =>
                invalid("Read Calton ordinary response: " + cause.message),
              ),
              Effect.provide(RuntimeContext.phantom),
            ),
          );
        }).pipe(Effect.provide(RuntimeContext.phantom));

        if (prior.kind === "first" && prior.publishedAt !== previousPublishedAt)
          return yield* invalid(
            "Calton candidate baseline publication time differs from the sealed legacy predecessor.",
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
