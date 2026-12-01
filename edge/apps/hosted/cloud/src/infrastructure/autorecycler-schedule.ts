import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import {
  AutoRecyclerInvocation,
  autoRecyclerDay,
} from "@junkyard-index/crawlers/autorecycler-archive";
import { crawlReceipts } from "./crawl-receipts.ts";
import { AutoRecyclerDaily } from "./autorecycler-daily.ts";

export const autoRecyclerSchedule = Effect.gen(function* () {
  const daily = yield* AutoRecyclerDaily;

  const bucket = yield* Cloudflare.R2.ReadBucket(crawlReceipts).pipe(
    Effect.provide(Cloudflare.R2.ReadBucketBinding),
  );

  yield* Cloudflare.Workers.cron("0 * * * *", (controller) =>
    Effect.gen(function* () {
      for (const shift of [86400000, 0]) {
        const day = autoRecyclerDay(controller.scheduledTime - shift);
        const object = yield* bucket.get("live/autorecycler/" + day + "/ready.json");

        if (!object) continue;

        if (object.size > 2048)
          return yield* Effect.fail("AutoRecycler daily pointer exceeds its byte limit");

        const input = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(AutoRecyclerInvocation),
        )(yield* object.text(), { onExcessProperty: "error" });

        if (input.day !== day)
          return yield* Effect.fail("AutoRecycler ready pointer declares another ingestion day");
        // Cloudflare's createBatch ignores existing IDs, including completed instances.
        yield* daily.createBatch([
          { id: "autorecycler-" + day + "-" + input.runId, params: input },
        ]);
      }
    }).pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.tapError((error) => Effect.logError("AutoRecycler closed-day dispatch failed", error)),
    ),
  );
}).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive));
