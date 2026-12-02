import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { PullNSaveDaily } from "./infrastructure/pullnsave-daily.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class PullNSavePublisher extends Cloudflare.Worker<PullNSavePublisher, {}>()(
  "PullNSavePublisher",
) {}

export default PullNSavePublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-pullnsave-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("PULLNSAVE_PUBLISHER", "pullnsave-publisher.js")),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* PullNSaveDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
