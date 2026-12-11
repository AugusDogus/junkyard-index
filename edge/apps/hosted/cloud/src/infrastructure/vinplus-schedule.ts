import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { VINPLUS_MAX_ARCHIVE_BYTES } from "@junkyard-index/crawlers/vinplus-archive";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { previousSourceCensus } from "../publication/source.ts";
import {
  configuredOrdinaryVinplusReader,
  ordinaryError,
  vinplusOrdinaryIdentity,
} from "../vinplus/ordinary.ts";
import { connectRequestDatabase } from "./database.ts";
import { VinplusDaily } from "./vinplus-workflow.ts";

const VINPLUS_ORDINARY_CRON = "35 * * * *";
const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };
const dayMs = 86_400_000;

export const scheduleVinplus = Effect.gen(function* () {
  const daily = yield* VinplusDaily;
  const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

  const bucket = yield* Cloudflare.R2.ReadWriteBucket(receipts).pipe(
    Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
  );

  const database = yield* connectRequestDatabase(
    yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
  );

  const poll = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const prior = yield* previousSourceCensus("vinplus");

    const [calendar] = yield* sql<{ day_start: number | null; directory: boolean }>`SELECT
      (SELECT min((plan->>'startedAt')::float8) FROM inventory.source_census
       WHERE source='vinplus' AND run_id=${prior.runId} AND receipt IS NOT NULL) AS day_start,
      EXISTS(SELECT FROM inventory.native_yard_directory n JOIN inventory.yard_page_publication p USING(singleton)
       WHERE n.catalog IS NOT NULL AND n.taxonomy IS NOT NULL) AS directory`;

    if (!calendar?.directory)
      return yield* ordinaryError(
        "VinPlus requires the verified existing yard-directory bootstrap before recurring publication.",
      );

    const firstUnpublishedDay =
      (Math.floor((calendar.day_start ?? prior.publishedAt) / dayMs) + 1) * dayMs;

    const reader = yield* configuredOrdinaryVinplusReader;
    const selected = yield* reader.next(firstUnpublishedDay, prior.publishedAt);

    if (!selected) return;
    const identity = vinplusOrdinaryIdentity(selected);
    const instanceId = `vinplus-${identity.day}-${identity.runId}`;

    const known = yield* daily.get(instanceId).pipe(
      Effect.flatMap((instance) => instance.status()),
      Effect.map(Option.some),
      Effect.catchCause(() => Effect.succeed(Option.none())),
    );

    if (Option.isSome(known) && known.value.status !== "unknown") {
      if (
        known.value.status === "errored" ||
        known.value.status === "terminated" ||
        known.value.status === "paused"
      )
        return yield* ordinaryError(
          `VinPlus ordinary Workflow ${instanceId} is ${known.value.status}. Review the retained candidate before resuming.`,
        );

      return;
    }

    const { release, raw } = yield* reader.archive(selected);
    const key = "archive/vinplus/cursor/" + release.archiveDigest;
    const bytes = new TextEncoder().encode(raw);

    yield* bucket.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } });
    const stored = yield* bucket.get(key);

    if (
      !stored ||
      stored.size !== bytes.length ||
      stored.size > VINPLUS_MAX_ARCHIVE_BYTES ||
      !Buffer.from(yield* stored.bytes()).equals(bytes)
    )
      return yield* ordinaryError(
        "VinPlus immutable archive readback differs from the accepted ordinary cursor.",
      );

    const started = yield* daily
      .create({
        id: instanceId,
        params: release,
        retention: { successRetention: "7 days", errorRetention: "14 days" },
      })
      .pipe(
        Effect.catchCause(() =>
          daily.get(instanceId).pipe(Effect.tap((instance) => instance.status())),
        ),
      );

    yield* Effect.logInfo("Dispatched private VinPlus ordinary replay", {
      instanceId: started.id,
      day: release.day,
      archiveBytes: bytes.length,
    });
  });

  yield* Cloudflare.Workers.cron(VINPLUS_ORDINARY_CRON, () =>
    poll.pipe(
      Effect.provide(database),
      Effect.provide(RuntimeContext.phantom),
      Effect.catchTag("VinplusOrdinaryError", (error) =>
        Effect.logWarning("VinPlus ordinary replay held", { reason: error.message }),
      ),
      Effect.catchCause(() =>
        Effect.logWarning("VinPlus ordinary replay held by its private runtime."),
      ),
    ),
  );
}).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive));
