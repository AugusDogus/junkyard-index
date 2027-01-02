import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import type { SqlClient } from "effect/sql";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { dashboardAssets } from "./infrastructure/dashboard-assets-bucket.ts";
import { requestDatabase } from "./infrastructure/database.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import { readDirectoryDifferences, readSearchDifferences } from "./publication/directory-check.ts";
import { DirectoryCountsDiffer, reportFailure, SearchCountsDiffer } from "./telemetry/sentry.ts";
import { snapshotStore } from "./yard-snapshots/r2-store.ts";
import { runSnapshotSync } from "./yard-snapshots/sync.ts";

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
      runSnapshotSync(store).pipe(Effect.provide(database)),
    );

    // Each check reports for itself, so one that fails does not stop the other.
    const reported = <E>(check: Effect.Effect<void, E, SqlClient.SqlClient>) =>
      check.pipe(
        Effect.provide(database),
        Effect.tapCause(reportFailure("snapshots.directoryCheck")),
        Effect.tapCause((cause) => Effect.logError("Daily yard count check failed", cause)),
        Effect.exit,
      );

    yield* Cloudflare.Workers.cron(directoryCheckCron, () =>
      reported(
        Effect.flatMap(readDirectoryDifferences, (paths) =>
          paths.length > 0
            ? Effect.fail(new DirectoryCountsDiffer({ paths: paths.slice(0, 20) }))
            : Effect.logInfo("Every yard's directory count matches its live cars"),
        ),
      ).pipe(
        Effect.andThen(
          reported(
            Effect.flatMap(readSearchDifferences, (paths) =>
              paths.length > 0
                ? Effect.fail(new SearchCountsDiffer({ paths: paths.slice(0, 20) }))
                : Effect.logInfo("Search has exactly the inventory's cars in every yard"),
            ),
          ),
        ),
      ),
    );

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
