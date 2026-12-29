import * as Cloudflare from "alchemy/Cloudflare";
import { Cause, Config, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { dashboardAssets } from "./infrastructure/dashboard-assets-bucket.ts";
import { requestDatabase } from "./infrastructure/database.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import { readDirectoryDifferences } from "./publication/directory-check.ts";
import { DirectoryCountsDiffer, reportFailure, YardsStuck } from "./telemetry/sentry.ts";
import { snapshotStore } from "./yard-snapshots/r2-store.ts";
import { syncYardSnapshots } from "./yard-snapshots/sync.ts";

/** The day's crawl starts at 04:00 UTC, and nearly every source has saved by 14:00. */
const directoryCheckCron = "30 14 * * *";

/**
 * Writes what the public pages read. It has its own Worker because one large source is minutes
 * of reading and compressing, which neither a crawl nor a buyer's request should wait for.
 */
export class Snapshots extends Cloudflare.Worker<Snapshots, {}>()("Snapshots") {}

export default Snapshots.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("SNAPSHOTS", "snapshot-worker.js", ["snapshot-worker.js.map"])),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      placement: { region: yield* Config.NonEmptyString("CLOUD_PLACEMENT_REGION") },
      limits: { cpuMs: 300_000 },
      env: yield* telemetryBindings,
    };
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    const store = yield* Cloudflare.R2.ReadWriteBucket(dashboardAssets).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
      Effect.map(snapshotStore),
    );

    yield* Cloudflare.Workers.cron("* * * * *", () =>
      syncYardSnapshots(store).pipe(
        Effect.provide(database),
        Effect.tap((result) =>
          result.status === "published" && result.stuck.length > 0
            ? reportFailure("snapshots.sync")(
                Cause.fail(new YardsStuck({ paths: result.stuck.slice(0, 20) })),
              )
            : Effect.void,
        ),
        Effect.tap((result) =>
          result.status === "current" ? Effect.void : Effect.logInfo("Yard snapshot sync", result),
        ),
        Effect.tapCause(reportFailure("snapshots.sync")),
        Effect.tapCause((cause) => Effect.logError("Yard snapshot sync failed", cause)),
      ),
    );

    yield* Cloudflare.Workers.cron(directoryCheckCron, () =>
      readDirectoryDifferences.pipe(
        Effect.provide(database),
        Effect.flatMap((paths) =>
          paths.length > 0
            ? Effect.fail(new DirectoryCountsDiffer({ paths: paths.slice(0, 20) }))
            : Effect.logInfo("Every yard's directory count matches its live cars"),
        ),
        Effect.tapCause(reportFailure("snapshots.directoryCheck")),
        Effect.tapCause((cause) => Effect.logError("Directory count check failed", cause)),
      ),
    );

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
