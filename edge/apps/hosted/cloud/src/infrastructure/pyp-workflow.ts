import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { PypDailyError } from "@junkyard-index/crawlers/pyp-daily";
import { type PypArchiveStore, type PypReplay, replayPypArchive } from "../pyp/archive.ts";
import {
  openPypArchive,
  PypPublication,
  preparePypCensus,
  pypCensusIdentity,
} from "../pyp/publication.ts";
import {
  openSourceCensus,
  previousSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { connectRequestDatabase } from "./database.ts";
import { pypReceipts } from "./pyp-receipts.ts";

export class PypDaily extends Cloudflare.Workflow<PypDaily>()(
  "PypDaily",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* pypReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const store: PypArchiveStore = {
      read: (key, maxBytes) =>
        Effect.gen(function* () {
          const object = yield* bucket.get(key);

          if (!object || object.size < 1 || object.size > maxBytes)
            return yield* Effect.fail("Missing or oversized object.");
          const bytes = yield* object.bytes();

          if (bytes.byteLength !== object.size) return yield* Effect.fail("Truncated object.");

          return bytes;
        }).pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.mapError(
            () =>
              new PypDailyError({
                message:
                  "Missing, oversized or incomplete PYP object at " +
                  key +
                  ". Restore the pinned bytes.",
              }),
          ),
        ),
      create: (key, body) =>
        bucket.put(key, body, { onlyIf: { etagDoesNotMatch: "*" } }).pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.map((created) => created !== null),
          Effect.mapError(
            () =>
              new PypDailyError({
                message: "Could not create PYP object at " + key + ". Retry the same source run.",
              }),
          ),
        ),
    };

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", {
        stack: "junkyard-index-rewrite",
        stage: "parallel",
      }),
    );

    return (input: typeof PypReplay.Type | PypPublication) =>
      Effect.gen(function* () {
        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        if ("candidateRunId" in input) {
          const release = yield* Schema.decodeUnknownEffect(PypPublication)(input, {
            onExcessProperty: "error",
          });

          if (event.instanceId !== "pyp-publish-" + release.day + "-" + release.candidateRunId)
            return yield* new PypDailyError({
              message: "PYP publication requires its own candidate run and matching instance ID.",
            });
          const identity = pypCensusIdentity(release);
          const archive = yield* openPypArchive(release, store.read);
          yield* step.do({
            name: "open-publication",
            effect: Effect.gen(function* () {
              const existing = yield* readSourceCensusPlan(identity);

              if (existing) return;
              const previous = yield* previousSourceCensus("pyp");

              if (
                previous.accepted !== release.predecessor.accepted ||
                previous.publishedAt !== release.predecessor.publishedAt
              )
                return yield* new PypDailyError({
                  message: "PYP publication requires the verified ordinary predecessor.",
                });
              yield* openSourceCensus(yield* preparePypCensus(release, archive));
            }).pipe(Effect.provide(database)),
          });

          for (let ordinal = 0; ordinal < release.pages; ordinal++) {
            yield* step.do({
              name: "stage-publication-" + ordinal,
              effect: archive.part(ordinal).pipe(
                Effect.flatMap((part) => stageSourceCensusPart(identity, part)),
                Effect.provide(database),
              ),
            });
          }

          return yield* step.do({
            name: "publish",
            effect: publishSourceCensus(identity).pipe(Effect.provide(database)),
          });
        }

        return yield* replayPypArchive(input, event.instanceId, store, (name, effect) =>
          step.do({ name, effect, retries: { limit: 3, delay: "5 seconds", backoff: "constant" } }),
        );
      }).pipe(Effect.orDie);
  }),
) {}
