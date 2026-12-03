import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { ModelCensusDaily } from "./infrastructure/model-census-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class ModelCensusPublisher extends Cloudflare.Worker<ModelCensusPublisher, {}>()(
  "ModelCensusPublisher",
) {}

export default ModelCensusPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-model-census-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("MODEL_CENSUS_PUBLISHER", "model-census-publisher.js")),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* ModelCensusDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
