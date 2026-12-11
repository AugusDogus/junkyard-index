import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { VINPLUS_MAX_ARCHIVE_BYTES } from "@junkyard-index/crawlers/vinplus-archive";
import { Effect, Schema } from "effect";
import {
  openSourceCensus,
  previousSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  stageSourceCensusPart,
} from "../publication/source.ts";
import {
  prepareVinplusPublication,
  VinplusPublication,
  vinplusPublicationIdentity,
} from "../vinplus/publication.ts";
import { connectRequestDatabase } from "./database.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };

export class VinplusDaily extends Cloudflare.Workflow<VinplusDaily>()(
  "VinplusDaily",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    return (input: VinplusPublication) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(VinplusPublication)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== `vinplus-${release.day}-${release.runId}`)
          return yield* Effect.fail(
            "VinPlus Workflow instance must identify its sealed day and candidate run.",
          );

        const step = yield* Cloudflare.Workflows.WorkflowStep;
        const id = vinplusPublicationIdentity(release);

        const prior = yield* step.do({
          name: "previous-accepted",
          effect: Effect.gen(function* () {
            const existing = yield* readSourceCensusPlan(id);

            return existing?.priorAccepted ?? (yield* previousSourceCensus(id.source)).accepted;
          }).pipe(Effect.provide(database)),
        });

        const { manifest, parts, warnings } = yield* Effect.gen(function* () {
          const object = yield* bucket.get("archive/vinplus/cursor/" + release.archiveDigest);

          if (!object || object.size < 1 || object.size > VINPLUS_MAX_ARCHIVE_BYTES)
            return yield* Effect.fail(
              "VinPlus terminal archive is missing or outside its byte bound.",
            );

          const bytes = yield* object.bytes();

          if (bytes.length !== object.size)
            return yield* Effect.fail("VinPlus terminal archive length differs from R2 metadata.");

          const raw = yield* Effect.try({
            try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
            catch: () => "VinPlus terminal archive is malformed UTF-8.",
          });

          return yield* prepareVinplusPublication(release, raw, prior);
        }).pipe(Effect.provide(RuntimeContext.phantom));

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

        return { ...published, archiveDigest: release.archiveDigest, warnings };
      }).pipe(Effect.orDie);
  }),
) {}
