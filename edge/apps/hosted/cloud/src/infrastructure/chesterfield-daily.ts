import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import {
  ChesterfieldRelease,
  prepareChesterfieldPublication,
} from "../chesterfield/publication.ts";
import {
  openSourceCensus,
  previousSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { crawlReceipts } from "./crawl-receipts.ts";
import { requestDatabase } from "./database.ts";

export class ChesterfieldDaily extends Cloudflare.Workflow<ChesterfieldDaily>()(
  "ChesterfieldDaily",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadBucket(crawlReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* requestDatabase;

    return (input: typeof ChesterfieldRelease.Type) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(ChesterfieldRelease)(input, {
          onExcessProperty: "error",
        });

        const { source, day, runId, closureSha256, publicationSha256 } = release;
        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== "chesterfield-" + day + "-" + runId)
          return yield* Effect.fail(
            "Chesterfield Workflow instance must identify the sealed day and candidate run.",
          );
        const step = yield* Cloudflare.Workflows.WorkflowStep;
        const id = { source, day, runId, closureSha256 };

        const key =
          "archive/chesterfield/" + day + "/" + runId + "/publication/" + publicationSha256;

        const { manifest, parts } = yield* Effect.gen(function* () {
          const file = yield* bucket.get(key);

          if (!file || file.size < 1 || file.size > 16 * 1024 * 1024)
            return yield* Effect.fail(
              "Missing or oversized Chesterfield publication. Restore the object named by the verified close.",
            );
          const bytes = yield* file.bytes();

          if (bytes.length !== file.size)
            return yield* Effect.fail("Incomplete Chesterfield publication object.");

          return yield* prepareChesterfieldPublication(release, bytes);
        }).pipe(Effect.provide(RuntimeContext.phantom));

        yield* step.do({
          name: "open",
          effect: Effect.gen(function* () {
            const existing = yield* readSourceCensusPlan(id);

            const priorAccepted =
              existing?.priorAccepted ?? (yield* previousSourceCensus(source)).accepted;

            yield* openSourceCensus({ ...manifest, priorAccepted });
          }).pipe(Effect.provide(database)),
        });

        for (const part of parts) {
          yield* step.do({
            name: "stage-" + part.ordinal,
            effect: stageSourceCensusPart(id, part).pipe(Effect.provide(database)),
          });
        }

        return yield* step.do({
          name: "publish",
          effect: publishSourceCensus(id).pipe(Effect.provide(database)),
        });
      }).pipe(Effect.orDie);
  }),
) {}
