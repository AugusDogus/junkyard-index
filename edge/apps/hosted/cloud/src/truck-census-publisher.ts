import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { TruckCensusWorkflow } from "./infrastructure/truck-census-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class TruckCensusPublisher extends Cloudflare.Worker<TruckCensusPublisher, {}>()(
  "TruckCensusPublisher",
) {}

export default TruckCensusPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-truck-census-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("TRUCK_CENSUS_PUBLISHER", "truck-census-publisher.js")),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* TruckCensusWorkflow;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
