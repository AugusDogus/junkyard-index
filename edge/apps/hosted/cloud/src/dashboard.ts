import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { reportDashboardResponse, reportFailure } from "./telemetry/sentry.ts";
import { Effect } from "effect";
import { dashboardSite } from "../alchemy.dashboard-assets.ts";
import { Dashboard } from "./infrastructure/dashboard-worker.ts";
import { dashboardBuild, marketingCompatibility } from "./infrastructure/worker-build.ts";
import { renderDocument } from "./dashboard/document.ts";

const server = () =>
  import("@junkyard-index/hosted-cloud-web/server").then((module) => module.default);

export default Dashboard.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };
    const site = yield* dashboardSite;

    return {
      main: import.meta.url,
      workersDev: false,
      build: dashboardBuild,
      ...(yield* workerArtifact("DASHBOARD", "dashboard-dashboard.js")),
      env: { ...(yield* telemetryBindings), DASHBOARD_SITE_BUILD: site.hash },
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
    }),
  ),
);
