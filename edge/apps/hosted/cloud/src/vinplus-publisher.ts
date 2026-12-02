import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { VinplusDaily } from "./infrastructure/vinplus-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class VinplusPublisher extends Cloudflare.Worker<VinplusPublisher, {}>()(
  "VinplusPublisher",
) {}

export default VinplusPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-vinplus-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("VINPLUS_PUBLISHER", "vinplus-publisher.js")),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* VinplusDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
