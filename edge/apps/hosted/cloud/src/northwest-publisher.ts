import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { NorthwestDaily } from "./infrastructure/northwest-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class NorthwestPublisher extends Cloudflare.Worker<NorthwestPublisher, {}>()(
  "NorthwestPublisher",
) {}

export default NorthwestPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-northwest-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("NORTHWEST_PUBLISHER", "northwest-publisher.js", [
        "northwest-publisher.js.map",
      ])),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* NorthwestDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
