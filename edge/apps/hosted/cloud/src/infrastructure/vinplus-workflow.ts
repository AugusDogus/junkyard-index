import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import {
  replayVinplusArchive,
  summarizeVinplusCensus,
  VinplusReplay,
  VINPLUS_MAX_ARCHIVE_BYTES,
} from "@junkyard-index/crawlers/vinplus-archive";
import { Effect, Schema } from "effect";
import { crawlReceipts } from "./crawl-receipts.ts";

export class VinplusCrawl extends Cloudflare.Workflow<VinplusCrawl>()(
  "VinplusCrawl",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadBucket(crawlReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    return (input: typeof VinplusReplay.Type) =>
      Effect.gen(function* () {
        const replay = yield* Schema.decodeUnknownEffect(VinplusReplay)(input, {
          onExcessProperty: "error",
        });

        const step = yield* Cloudflare.Workflows.WorkflowStep;

        return yield* step.do({
          name: "replay-terminal-vinplus-cursor",
          retries: { limit: 2, delay: "15 seconds", backoff: "constant" },
          effect: Effect.gen(function* () {
            const key = "archive/vinplus/cursor/" + replay.archiveDigest;
            const object = yield* bucket.get(key);

            if (!object || object.size < 1 || object.size > VINPLUS_MAX_ARCHIVE_BYTES)
              return yield* Effect.fail(
                "VinPlus terminal archive is missing or outside its byte bound.",
              );

            const bytes = yield* object.bytes();

            if (bytes.length !== object.size)
              return yield* Effect.fail(
                "VinPlus terminal archive length differs from R2 metadata.",
              );

            const raw = yield* Effect.try({
              try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
              catch: () => "VinPlus terminal archive is malformed UTF-8.",
            });

            const result = yield* replayVinplusArchive(replay, raw);

            return { archiveDigest: replay.archiveDigest, ...summarizeVinplusCensus(result) };
          }).pipe(Effect.provide(RuntimeContext.phantom)),
        });
      }).pipe(Effect.orDie);
  }),
) {}
