import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { dashboardAssets } from "./infrastructure/dashboard-assets-bucket.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import { runSiteRefresh, SiteRefresh } from "./site-snapshots/refresh.ts";
import { siteRelease } from "./site-snapshots/release.ts";
import { reportFailure } from "./telemetry/sentry.ts";
import { snapshotStore } from "./yard-snapshots/r2-store.ts";

class InvalidSiteRefresh extends Schema.TaggedError<InvalidSiteRefresh>()("InvalidSiteRefresh", {
  message: Schema.String,
}) {}

/** The one setting for how often site-wide pages change: "release", or a number of minutes. */
const siteRefreshSetting = Config.String("SITE_REFRESH").pipe(Config.withDefault("60"));

const siteRefresh = siteRefreshSetting.pipe(
  Effect.flatMap((value) =>
    Option.match(SiteRefresh.parse(value), {
      onNone: () =>
        Effect.fail(
          new InvalidSiteRefresh({
            message: `SITE_REFRESH is "${value}". Use "release", or a whole number of minutes from 1 to 9999.`,
          }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);

/**
 * Builds the state, city and chain pages' data from stored yards. It has its own Worker because
 * it reads every yard in one run, and so needs the memory to itself.
 */
export class SitePages extends Cloudflare.Worker<SitePages, {}>()("SitePages") {}

export default SitePages.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    yield* siteRefresh.pipe(Effect.orDie);

    return {
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("SITE_PAGES", "site-worker.js", ["site-worker.js.map"])),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      limits: { cpuMs: 300_000 },
      env: {
        ...(yield* telemetryBindings),
        SITE_REFRESH: yield* siteRefreshSetting,
        SITE_RELEASE: String(yield* siteRelease),
      },
    };
  }).pipe(Effect.orDie),
  Effect.gen(function* () {
    const store = yield* Cloudflare.R2.ReadWriteBucket(dashboardAssets).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
      Effect.map(snapshotStore),
    );

    yield* Cloudflare.Workers.cron("* * * * *", () =>
      Effect.all({ refresh: siteRefresh, release: siteRelease }).pipe(
        Effect.tapCause(reportFailure("site.refresh")),
        Effect.tapCause((cause) => Effect.logError("Site page refresh failed", cause)),
        Effect.flatMap((options) => runSiteRefresh(store, options)),
      ),
    );

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
