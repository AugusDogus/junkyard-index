import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { connectRequestDatabase } from "./infrastructure/database.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import {
  decodeWeberbrothersManifest,
  replayWeberbrothersDay,
  weberbrothersArchivePrefix,
  WeberbrothersRelease,
} from "./weberbrothers/archive.ts";
import {
  openWeberbrothersPublication,
  prepareWeberbrothersPublication,
} from "./weberbrothers/publication.ts";
import { publishSourceCensus, stageSourceCensusPart } from "./publication/source.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };

class WeberbrothersDaily extends Cloudflare.Workflow<WeberbrothersDaily>()(
  "WeberbrothersDaily",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    const read = (key: string, limit: number) =>
      Effect.gen(function* () {
        const object = yield* bucket.get(key);

        if (!object || object.size < 1 || object.size > limit)
          return yield* Effect.fail("Weber Brothers receipt is missing or exceeds its size limit.");

        const bytes = yield* object.bytes();

        if (bytes.length !== object.size)
          return yield* Effect.fail("Weber Brothers receipt size differs from its object.");

        return bytes;
      }).pipe(Effect.provide(RuntimeContext.phantom));

    return (input: typeof WeberbrothersRelease.Type) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(WeberbrothersRelease)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== `weberbrothers-${release.day}-${release.runId}`)
          return yield* Effect.fail(
            "Use the approved Weber Brothers day and run as the Workflow identity.",
          );

        const step = yield* Cloudflare.Workflows.WorkflowStep;
        const prefix = weberbrothersArchivePrefix(release);

        const manifest = yield* step.do({
          name: "open-archive",
          effect: read(`${prefix}/${release.closureSha256}.json`, 1024 * 1024).pipe(
            Effect.flatMap((raw) => decodeWeberbrothersManifest(release, raw)),
          ),
        });

        const replay = replayWeberbrothersDay(manifest);

        for (const [i, digest] of manifest.segments.entries()) {
          const result = yield* step.do({
            name: "parse-segment-" + i,
            effect: read(`${prefix}/segments/${digest}.json.gz`, 24 * 1024 * 1024).pipe(
              Effect.flatMap((bytes) => replay.read(bytes, digest)),
            ),
          });

          replay.append(result);
        }

        const census = yield* replay.finish;

        const { plan, parts } = yield* prepareWeberbrothersPublication(release, manifest, census);

        yield* step.do({
          name: "open-census",
          effect: openWeberbrothersPublication(plan).pipe(Effect.provide(database)),
        });

        for (const part of parts) {
          yield* step.do({
            name: "stage-part-" + part.ordinal,
            effect: stageSourceCensusPart(release, part).pipe(Effect.provide(database)),
          });
        }

        return yield* step.do({
          name: "publish",
          effect: publishSourceCensus(release).pipe(Effect.provide(database)),
        });
      }).pipe(Effect.orDie);
  }),
) {}

export class WeberbrothersPublisher extends Cloudflare.Worker<WeberbrothersPublisher, {}>()(
  "WeberbrothersPublisher",
) {}

export default WeberbrothersPublisher.make(
  Effect.sync(() => {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-weberbrothers-publisher",
      main: import.meta.url,
      build: workerBuild,
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* WeberbrothersDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
