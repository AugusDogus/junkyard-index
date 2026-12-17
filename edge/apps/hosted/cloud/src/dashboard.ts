import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { reportDashboardResponse, reportFailure } from "./telemetry/sentry.ts";
import { Config, Effect, Option, Schema } from "effect";
import { dashboardSite } from "../alchemy.dashboard-assets.ts";
import { Dashboard } from "./infrastructure/dashboard-worker.ts";
import { dashboardBuild, marketingCompatibility } from "./infrastructure/worker-build.ts";
import { renderBufferedDocument, renderDocument } from "./dashboard/document.ts";

const retainedBuild = Config.schema(
  Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  "JUNKYARD_DASHBOARD_SITE_BUILD",
).pipe(Config.option);

const server = () =>
  import("@junkyard-index/hosted-cloud-web/server").then((module) => module.default);

export default Dashboard.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };
    const site = yield* dashboardSite;
    const artifact = yield* workerArtifact("DASHBOARD", "dashboard-dashboard.js");
    const pinnedBuild = "bundle" in artifact ? yield* retainedBuild : Option.none();
    const siteBuild = Option.isSome(pinnedBuild) ? pinnedBuild.value : site.hash;

    return {
      main: import.meta.url,
      workersDev: false,
      build: dashboardBuild,
      ...artifact,
      env: { ...(yield* telemetryBindings), DASHBOARD_SITE_BUILD: siteBuild },
      compatibility: marketingCompatibility,
    };
  }),
  Effect.succeed(
    Dashboard.of({
      render: (request, read) =>
        Effect.promise(() => renderDocument(request, read, server)).pipe(
          Effect.tapCause(reportFailure("dashboard.render")),
          Effect.tap(reportDashboardResponse),
        ),
      renderBuffered: (request, preloads) =>
        Effect.promise(() => renderBufferedDocument(request, preloads, server)).pipe(
          Effect.tapCause(reportFailure("dashboard.render")),
          Effect.tap(reportDashboardResponse),
        ),
    }),
  ),
);
