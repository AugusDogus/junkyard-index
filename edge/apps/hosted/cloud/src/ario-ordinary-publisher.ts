import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { ArioOrdinaryDaily } from "./infrastructure/ario-ordinary-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class ArioOrdinaryPublisher extends Cloudflare.Worker<ArioOrdinaryPublisher, {}>()(
  "ArioOrdinaryPublisher",
) {}

export default ArioOrdinaryPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-ario-ordinary-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("ARIO_ORDINARY_PUBLISHER", "ario-ordinary-publisher.js")),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* ArioOrdinaryDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
