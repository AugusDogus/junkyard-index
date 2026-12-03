import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { PrattDaily } from "./infrastructure/pratt-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class PrattPublisher extends Cloudflare.Worker<PrattPublisher, {}>()("PrattPublisher") {}

export default PrattPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-pratt-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("PRATT_PUBLISHER", "pratt-publisher.js", [
        "pratt-publisher.js.map",
      ])),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* PrattDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
