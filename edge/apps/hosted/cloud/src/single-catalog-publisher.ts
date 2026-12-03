import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { SingleCatalogDaily } from "./infrastructure/single-catalog-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class SingleCatalogPublisher extends Cloudflare.Worker<SingleCatalogPublisher, {}>()(
  "SingleCatalogPublisher",
) {}

export default SingleCatalogPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-single-catalog-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("SINGLE_CATALOG_PUBLISHER", "single-catalog-publisher.js", [
        "single-catalog-publisher.js.map",
      ])),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* SingleCatalogDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
