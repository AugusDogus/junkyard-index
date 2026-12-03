import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { VinplusDaily } from "./infrastructure/vinplus-workflow.ts";
import { scheduleVinplus } from "./infrastructure/vinplus-schedule.ts";
import { vinplusRuntimeSchedule, vinplusSchedule } from "./vinplus/ordinary.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class VinplusPublisher extends Cloudflare.Worker<VinplusPublisher, {}>()(
  "VinplusPublisher",
) {}

export default VinplusPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    const enabled = yield* vinplusSchedule;

    const scheduleBindings = {
      // Keep the incumbent plain-text binding in place for rollback.
      VINPLUS_ORDINARY_SCHEDULE: String(enabled),
      VINPLUS_ORDINARY_MODE: enabled ? "ordinary" : "disabled",
    };

    const env = enabled
      ? {
          ...scheduleBindings,
          VINPLUS_ORDINARY_TURSO_URL: yield* Config.String("VINPLUS_ORDINARY_TURSO_URL"),
          VINPLUS_ORDINARY_TURSO_READ_TOKEN: yield* Config.Redacted(
            "VINPLUS_ORDINARY_TURSO_READ_TOKEN",
          ),
        }
      : scheduleBindings;

    return {
      env,
      name: "junkyard-index-vinplus-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("VINPLUS_PUBLISHER", "vinplus-publisher.js", [
        "vinplus-publisher.js.map",
      ])),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* VinplusDaily;

    const schedule = globalThis.__ALCHEMY_RUNTIME__ ? vinplusRuntimeSchedule : vinplusSchedule;

    if (yield* schedule) yield* scheduleVinplus;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
