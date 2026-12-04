import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { PickapartvaDaily } from "./infrastructure/pickapartva-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class PickapartvaPublisher extends Cloudflare.Worker<PickapartvaPublisher, {}>()(
  "PickapartvaPublisher",
) {}

export default PickapartvaPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-pickapartva-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("PICKAPARTVA_PUBLISHER", "pickapartva-publisher.js")),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* PickapartvaDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
