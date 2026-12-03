import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { TritownDaily } from "./infrastructure/tritown-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class TritownPublisher extends Cloudflare.Worker<TritownPublisher, {}>()(
  "TritownPublisher",
) {}

export default TritownPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-tritown-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("TRITOWN_PUBLISHER", "tritown-publisher.js")),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* TritownDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
